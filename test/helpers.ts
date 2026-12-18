import type { Json, KeyValue } from "../src/server/store.js"

export class MemoryKv implements KeyValue {
  readonly data = new Map<string, Json>()
  failWrites = false

  async get(key: string) {
    return this.data.get(key)
  }
  async set(key: string, value: Json) {
    if (this.failWrites) throw new Error("disk full")
    this.data.set(key, value)
  }
  async remove(key: string) {
    this.data.delete(key)
  }
  async scan(options: { prefix: string; after?: string; limit?: number }) {
    const entries = [...this.data.entries()]
      .filter(([key]) => key.startsWith(options.prefix))
      .map(([key, value]) => ({ key, value }))
    return { entries }
  }
}

export interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

export const stepEnded = (sessionID: string, assistantMessageID: string, finish = "stop") => ({
  type: "session.step.ended",
  data: { sessionID, assistantMessageID, finish },
})

export const textEnded = (sessionID: string, assistantMessageID: string, ordinal: number, text: string) => ({
  type: "session.text.ended",
  data: { sessionID, assistantMessageID, ordinal, text },
})
