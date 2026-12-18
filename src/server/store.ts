import { isStyle } from "../core/prompt.js"
import type { Overrides } from "../protocol.js"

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
  provider: string
  model: string
  at: number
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
    return isStoredRewrite(value) ? value : undefined
  }

  async putRewrite(sessionID: string, messageID: string, record: StoredRewrite): Promise<void> {
    await this.write(keys.rewrite(sessionID, messageID), record as unknown as Json)
    await this.write(keys.latest(sessionID), messageID)
  }

  async deleteRewrite(sessionID: string, messageID: string): Promise<void> {
    await this.erase(keys.rewrite(sessionID, messageID))
  }

  /** Every session that has a latest-rewrite pointer, durable or held in memory. */
  async latestPointers(): Promise<Map<string, string>> {
    const pointers = new Map<string, string>()
    const suffix = "/latest"
    const accept = (key: string, value: Json | undefined) => {
      if (typeof value !== "string" || !key.endsWith(suffix)) return
      pointers.set(key.slice(SESSION_PREFIX.length, key.length - suffix.length), value)
    }
    try {
      let after: string | undefined
      do {
        const page = await this.kv.scan({ prefix: SESSION_PREFIX, ...(after === undefined ? {} : { after }), limit: 200 })
        for (const entry of page.entries) accept(entry.key, entry.value)
        after = page.next
      } while (after !== undefined)
    } catch (error) {
      this.warn("scan", error)
    }
    for (const [key, value] of this.memory) if (key.startsWith(SESSION_PREFIX)) accept(key, value)
    return pointers
  }

  async getLatest(sessionID: string): Promise<string | undefined> {
    const value = await this.read(keys.latest(sessionID))
    return typeof value === "string" ? value : undefined
  }

  async getOverrides(): Promise<Overrides> {
    const value = await this.read(keys.overrides)
    if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
    const { enabled, style, language, model } = value
    return {
      ...(typeof enabled === "boolean" ? { enabled } : {}),
      ...(isStyle(style) ? { style } : {}),
      ...(typeof language === "string" && language !== "" ? { language } : {}),
      ...(typeof model === "string" && model !== "" ? { model } : {}),
    }
  }

  async putOverrides(overrides: Overrides): Promise<void> {
    await this.write(keys.overrides, { ...overrides })
  }

  async clearOverrides(): Promise<void> {
    await this.erase(keys.overrides)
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
