/** The rpc event another location's instance publishes after its state changed. */
export const REMOTE_STATE_EVENT = "rpc.claudish.stateUpdated"

export const SUBSCRIBED_EVENT_TYPES = [
  "session.step.ended",
  "session.step.failed",
  "session.text.ended",
  "session.deleted",
  "session.revert.committed",
  "session.execution.interrupted",
  REMOTE_STATE_EVENT,
] as const

export interface RawEvent {
  readonly type: string
  readonly data?: unknown
  /** Absent on some event types, such as session.execution.* and session.forked. */
  readonly location?: { readonly directory?: string } | null
}

export type NormalizedEvent =
  | { kind: "stepEnded"; sessionID: string; assistantMessageID: string; finish: string | undefined }
  | { kind: "stepFailed"; sessionID: string; assistantMessageID: string }
  | { kind: "textEnded"; sessionID: string; assistantMessageID: string; ordinal: number; text: string }
  | { kind: "sessionDeleted"; sessionID: string }
  | { kind: "revertCommitted"; sessionID: string }
  | { kind: "interrupted"; sessionID: string }

/** Finishes whose message is incomplete or withheld, so there is nothing sensible to rewrite. */
const UNUSABLE_FINISHES: ReadonlySet<string> = new Set(["error", "content-filter", "length"])

export function isUsableFinish(finish: string): boolean {
  return !UNUSABLE_FINISHES.has(finish)
}

/** The finish of a step that ends in tool calls; the answer continues in a later step. */
export const TOOL_CALLS_FINISH = "tool-calls"

function fields(data: unknown): Record<string, unknown> | undefined {
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : undefined
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/** Maps one event of the `session.*` family to the plugin's own vocabulary; unknown or malformed events give undefined. */
export function normalizeEvent(event: RawEvent): NormalizedEvent | undefined {
  const data = fields(event.data)
  if (!data) return undefined
  const sessionID = nonEmpty(data["sessionID"])
  if (!sessionID) return undefined
  const assistantMessageID = nonEmpty(data["assistantMessageID"])

  switch (event.type) {
    case "session.step.ended": {
      const raw = data["finish"]
      const finish = typeof raw === "string" && raw.length > 0 ? raw : undefined
      return assistantMessageID ? { kind: "stepEnded", sessionID, assistantMessageID, finish } : undefined
    }
    case "session.step.failed":
      return assistantMessageID ? { kind: "stepFailed", sessionID, assistantMessageID } : undefined
    case "session.text.ended": {
      const ordinal = data["ordinal"]
      const text = data["text"]
      if (!assistantMessageID || typeof ordinal !== "number" || typeof text !== "string") return undefined
      return { kind: "textEnded", sessionID, assistantMessageID, ordinal, text }
    }
    case "session.deleted":
      return { kind: "sessionDeleted", sessionID }
    case "session.revert.committed":
      return { kind: "revertCommitted", sessionID }
    case "session.execution.interrupted":
      return { kind: "interrupted", sessionID }
    default:
      return undefined
  }
}

/** Remembers the most recent ids so a repeated step-ended event for one message is handled once. */
export class Deduper {
  private readonly seen = new Set<string>()
  constructor(private readonly capacity = 2000) {}

  /** Returns true the first time an id is seen. */
  firstSighting(id: string): boolean {
    if (this.seen.has(id)) return false
    this.seen.add(id)
    if (this.seen.size > this.capacity) {
      const oldest = this.seen.values().next().value
      if (oldest !== undefined) this.seen.delete(oldest)
    }
    return true
  }

  forget(id: string): void {
    this.seen.delete(id)
  }
}
