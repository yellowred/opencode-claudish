import { TOOL_CALLS_FINISH, type NormalizedEvent } from "./events.js"

export interface TextSource {
  /** Returns the message's text parts joined in order, or undefined when the text is unavailable. */
  take(sessionID: string, assistantMessageID: string): Promise<string | undefined>
}

export interface EventFed {
  observe(event: NormalizedEvent): void
}

const PART_SEPARATOR = "\n\n"

export function joinTextParts(parts: ReadonlyArray<string>): string | undefined {
  const joined = parts
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(PART_SEPARATOR)
  return joined.length > 0 ? joined : undefined
}

interface Buffered {
  sessionID: string
  parts: Map<number, string>
  /** Set once the step ended; an interruption only discards text from steps that never ended. */
  ended: boolean
}

/**
 * Collects `session.text.ended` payloads. Events are live-only, so text from before the plugin
 * subscribed is never available; the capacity bound keeps abandoned messages from accumulating.
 */
export class BufferedTextSource implements TextSource, EventFed {
  private readonly messages = new Map<string, Buffered>()
  constructor(private readonly capacity = 64) {}

  observe(event: NormalizedEvent): void {
    switch (event.kind) {
      case "textEnded": {
        const existing = this.messages.get(event.assistantMessageID)
        const entry = existing ?? { sessionID: event.sessionID, parts: new Map<number, string>(), ended: false }
        entry.parts.set(event.ordinal, event.text)
        // Re-insert so the most recently touched message is the last to be evicted.
        this.messages.delete(event.assistantMessageID)
        this.messages.set(event.assistantMessageID, entry)
        this.evict()
        return
      }
      case "stepEnded": {
        const entry = this.messages.get(event.assistantMessageID)
        if (!entry) return
        // Text before a tool call is provisional: a later step supersedes it. Dropping it here
        // (rather than marking the entry ended) keeps an interruption from treating it as final.
        if (event.finish === TOOL_CALLS_FINISH) this.messages.delete(event.assistantMessageID)
        else entry.ended = true
        return
      }
      case "stepFailed":
        this.messages.delete(event.assistantMessageID)
        return
      case "interrupted":
        for (const [id, entry] of this.messages) {
          if (entry.sessionID === event.sessionID && !entry.ended) this.messages.delete(id)
        }
        return
      case "sessionDeleted":
      case "revertCommitted":
        this.dropSession(event.sessionID)
        return
      default:
        return
    }
  }

  async take(_sessionID: string, assistantMessageID: string): Promise<string | undefined> {
    const entry = this.messages.get(assistantMessageID)
    if (!entry) return undefined
    const ordered = [...entry.parts.entries()].sort(([a], [b]) => a - b).map(([, text]) => text)
    return joinTextParts(ordered)
  }

  size(): number {
    return this.messages.size
  }

  private dropSession(sessionID: string): void {
    for (const [id, entry] of this.messages) {
      if (entry.sessionID === sessionID) this.messages.delete(id)
    }
  }

  private evict(): void {
    while (this.messages.size > this.capacity) {
      const oldest = this.messages.keys().next().value
      if (oldest === undefined) return
      this.messages.delete(oldest)
    }
  }
}

export interface MessagePart {
  readonly type: string
  readonly text?: unknown
}

export type FetchMessageParts = (
  sessionID: string,
  assistantMessageID: string,
) => Promise<ReadonlyArray<MessagePart> | undefined>

/** Reads the stored message, which is authoritative over streamed events. Text parts only. */
export class AuthoritativeTextSource implements TextSource {
  constructor(private readonly fetchParts: FetchMessageParts) {}

  async take(sessionID: string, assistantMessageID: string): Promise<string | undefined> {
    const parts = await this.fetchParts(sessionID, assistantMessageID)
    if (!parts) return undefined
    const texts = parts.flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    return joinTextParts(texts)
  }
}

/** Tries each source in order; a source that throws or returns nothing falls through to the next. */
export class FallbackTextSource implements TextSource {
  constructor(private readonly sources: ReadonlyArray<TextSource>) {}

  async take(sessionID: string, assistantMessageID: string): Promise<string | undefined> {
    for (const source of this.sources) {
      try {
        const text = await source.take(sessionID, assistantMessageID)
        if (text !== undefined) return text
      } catch {
        // Fall through to the next source.
      }
    }
    return undefined
  }
}

/**
 * The published plugin context has no message reader (checked against @opencode/plugin 2.6.3).
 * This probes for one at runtime so a later host that adds `session.message.get` is picked up.
 */
export function probeMessageFetcher(session: unknown): FetchMessageParts | undefined {
  const message = (session as { message?: { get?: unknown } } | undefined)?.message
  const get = message?.get
  if (typeof get !== "function") return undefined
  return async (sessionID, messageID) => {
    const result: unknown = await (get as (input: { sessionID: string; messageID: string }) => Promise<unknown>).call(
      message,
      { sessionID, messageID },
    )
    if (typeof result !== "object" || result === null) return undefined
    const record = result as { content?: unknown; parts?: unknown }
    const parts = Array.isArray(record.content) ? record.content : Array.isArray(record.parts) ? record.parts : undefined
    return parts as ReadonlyArray<MessagePart> | undefined
  }
}

export interface ContextMessage {
  readonly id: string
  readonly type: string
  readonly content?: unknown
  /** Present on user messages. */
  readonly text?: unknown
}

/** Reads one assistant message out of a session's model-context listing. */
export function fetcherFromContext(
  readContext: (sessionID: string) => Promise<ReadonlyArray<ContextMessage>>,
): FetchMessageParts {
  return async (sessionID, assistantMessageID) => {
    const messages = await readContext(sessionID)
    const message = messages.find((candidate) => candidate.id === assistantMessageID)
    if (message?.type !== "assistant" || !Array.isArray(message.content)) return undefined
    return message.content as ReadonlyArray<MessagePart>
  }
}
