import { isStyle } from "../core/prompt.js"
import { isNoticeKind, type NoticeKind, type Overrides } from "../protocol.js"

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

export interface KeyValue {
  get(key: string): Promise<Json | undefined>
  set(key: string, value: Json): Promise<void>
  remove(key: string): Promise<void>
  scan(options: {
    prefix: string
    after?: string
    limit?: number
  }): Promise<{ entries: ReadonlyArray<{ key: string; value: Json }>; next?: string }>
}

export interface StoredRewrite {
  status: "ready" | "skipped" | "failed"
  text?: string
  label?: string
  reason?: string
  /** Set on failed records and on the skipped record for a missing model; absent on older records. */
  kind?: NoticeKind
  provider: string
  model: string
  at: number
}

export type OverridesRead = { kind: "value"; overrides: Overrides } | { kind: "absent" } | { kind: "failed" }

export function parseOverrides(value: unknown): Overrides {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
  const { enabled, style, language, model } = value as Record<string, unknown>
  return {
    ...(typeof enabled === "boolean" ? { enabled } : {}),
    ...(isStyle(style) ? { style } : {}),
    ...(typeof language === "string" && language !== "" ? { language } : {}),
    ...(typeof model === "string" && model !== "" ? { model } : {}),
  }
}

/** The newest rewritten message of a session and, once claimed, the location that owns the session. */
export interface LatestPointer {
  messageID: string
  directory?: string
}

const SESSION_PREFIX = "session/"

export const keys = {
  rewrite: (sessionID: string, messageID: string) => `rewrite/${sessionID}/${messageID}`,
  rewritePrefix: (sessionID: string) => `rewrite/${sessionID}/`,
  latest: (sessionID: string) => `${SESSION_PREFIX}${sessionID}/latest`,
  overrides: "overrides",
} as const

function isStoredRewrite(value: unknown): value is StoredRewrite {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return (
    (record["status"] === "ready" || record["status"] === "skipped" || record["status"] === "failed") &&
    typeof record["provider"] === "string" &&
    typeof record["model"] === "string" &&
    typeof record["at"] === "number"
  )
}

/**
 * Durable storage with an in-memory fallback: when a write fails the value is served from memory
 * for the rest of the process and the failure is logged once.
 */
export class Store {
  private readonly memory = new Map<string, Json>()
  private warned = false

  constructor(
    private readonly kv: KeyValue,
    private readonly log: (message: string) => void = () => {},
  ) {}

  async getRewrite(sessionID: string, messageID: string): Promise<StoredRewrite | undefined> {
    const value = await this.read(keys.rewrite(sessionID, messageID))
    if (!isStoredRewrite(value)) return undefined
    // A kind written by a newer version is dropped rather than failing the whole record.
    const kind: unknown = value.kind
    if (kind === undefined || isNoticeKind(kind)) return value
    const { kind: _unknown, ...rest } = value as StoredRewrite
    return rest
  }

  /** Writes the record and moves the session's latest pointer to it, stamped with the owner's directory when known. */
  async putRewrite(sessionID: string, messageID: string, record: StoredRewrite, directory?: string): Promise<void> {
    await this.write(keys.rewrite(sessionID, messageID), record as unknown as Json)
    const pointer: Json = directory === undefined ? { messageID } : { messageID, directory }
    await this.write(keys.latest(sessionID), pointer)
  }

  /** A legacy pointer was a bare message id string; it parses without a directory. */
  async getLatestPointer(sessionID: string): Promise<LatestPointer | undefined> {
    const value = await this.read(keys.latest(sessionID))
    if (typeof value === "string" && value.length > 0) return { messageID: value }
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
    const { messageID, directory } = value
    if (typeof messageID !== "string" || messageID.length === 0) return undefined
    return typeof directory === "string" && directory.length > 0 ? { messageID, directory } : { messageID }
  }

  /**
   * Reads the shared overrides straight from durable storage. A failed read is distinct from an absent
   * key: absent means every override was cleared, failed means nothing is known.
   */
  async readOverrides(): Promise<OverridesRead> {
    let value: Json | undefined
    try {
      value = await this.kv.get(keys.overrides)
    } catch (error) {
      this.warn("read", error)
      return { kind: "failed" }
    }
    if (value === undefined || value === null) return { kind: "absent" }
    return { kind: "value", overrides: parseOverrides(value) }
  }

  /**
   * Overrides bypass the in-memory fallback: a value served from memory would mask later durable
   * changes made through another location, so the service tracks unpersisted changes itself.
   */
  async putOverrides(overrides: Overrides): Promise<boolean> {
    try {
      await this.kv.set(keys.overrides, { ...overrides })
      return true
    } catch (error) {
      this.warn("write", error)
      return false
    }
  }

  async clearOverrides(): Promise<boolean> {
    try {
      await this.kv.remove(keys.overrides)
      return true
    } catch (error) {
      this.warn("remove", error)
      return false
    }
  }

  async clearSession(sessionID: string): Promise<void> {
    await this.erase(keys.latest(sessionID))
    const prefix = keys.rewritePrefix(sessionID)
    for (const key of [...this.memory.keys()]) {
      if (key.startsWith(prefix)) this.memory.delete(key)
    }
    try {
      let after: string | undefined
      do {
        const page = await this.kv.scan({ prefix, ...(after === undefined ? {} : { after }), limit: 200 })
        for (const entry of page.entries) await this.kv.remove(entry.key)
        after = page.next
      } while (after !== undefined)
    } catch (error) {
      this.warn("scan/remove", error)
    }
  }

  private async read(key: string): Promise<Json | undefined> {
    const local = this.memory.get(key)
    if (local !== undefined) return local
    try {
      return await this.kv.get(key)
    } catch (error) {
      this.warn("read", error)
      return undefined
    }
  }

  private async write(key: string, value: Json): Promise<void> {
    try {
      await this.kv.set(key, value)
      this.memory.delete(key)
    } catch (error) {
      this.memory.set(key, value)
      this.warn("write", error)
    }
  }

  private async erase(key: string): Promise<void> {
    this.memory.delete(key)
    try {
      await this.kv.remove(key)
    } catch (error) {
      this.warn("remove", error)
    }
  }

  private warn(operation: string, error: unknown): void {
    if (this.warned) return
    this.warned = true
    const detail = error instanceof Error ? error.message : String(error)
    this.log(`claudish: storage ${operation} failed, serving from memory (${detail})`)
  }
}
