import { describe, expect, it } from "vitest"
import { keys, Store, type StoredRewrite } from "../src/server/store.js"
import { MemoryKv } from "./helpers.js"

const record: StoredRewrite = { status: "ready", text: "hi", label: "label", provider: "stub", model: "stub", at: 1 }

describe("Store", () => {
  it("uses the documented key layout", async () => {
    const kv = new MemoryKv()
    const store = new Store(kv)
    await store.putRewrite("ses_1", "msg_1", record)
    await store.putOverrides({ enabled: false })
    expect([...kv.data.keys()].sort()).toEqual(["overrides", "rewrite/ses_1/msg_1", "session/ses_1/latest"])
    expect(keys.latest("ses_1")).toBe("session/ses_1/latest")
    expect(await store.getLatest("ses_1")).toBe("msg_1")
    expect(await store.getRewrite("ses_1", "msg_1")).toEqual(record)
    expect(await store.getOverrides()).toEqual({ enabled: false })
  })

  it("rejects stored values of the wrong shape", async () => {
    const kv = new MemoryKv()
    kv.data.set("rewrite/s/m", { status: "bogus" })
    kv.data.set("overrides", { enabled: "yes" })
    const store = new Store(kv)
    expect(await store.getRewrite("s", "m")).toBeUndefined()
    expect(await store.getOverrides()).toEqual({})
  })

  it("serves from memory after a failed write and logs once", async () => {
    const kv = new MemoryKv()
    kv.failWrites = true
    const logs: string[] = []
    const store = new Store(kv, (message) => logs.push(message))
    await store.putRewrite("s", "m1", record)
    await store.putRewrite("s", "m2", record)
    expect(kv.data.size).toBe(0)
    expect(await store.getRewrite("s", "m1")).toEqual(record)
    expect(await store.getLatest("s")).toBe("m2")
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain("disk full")
  })

  it("prefers durable storage again once a write succeeds", async () => {
    const kv = new MemoryKv()
    const store = new Store(kv)
    kv.failWrites = true
    await store.putOverrides({ enabled: false })
    kv.failWrites = false
    await store.putOverrides({ enabled: true })
    expect(kv.data.get("overrides")).toEqual({ enabled: true })
    expect(await store.getOverrides()).toEqual({ enabled: true })
  })

  it("clears one session's records and pointer, leaving others", async () => {
    const kv = new MemoryKv()
    const store = new Store(kv)
    await store.putRewrite("a", "m1", record)
    await store.putRewrite("b", "m2", record)
    await store.clearSession("a")
    expect(await store.getRewrite("a", "m1")).toBeUndefined()
    expect(await store.getLatest("a")).toBeUndefined()
    expect(await store.getRewrite("b", "m2")).toEqual(record)
  })

  it("does not throw when storage reads fail", async () => {
    const kv = new MemoryKv()
    kv.get = async () => {
      throw new Error("unreadable")
    }
    const store = new Store(kv)
    expect(await store.getLatest("s")).toBeUndefined()
  })

  it("round-trips the rewrite overrides and drops invalid stored ones", async () => {
    const kv = new MemoryKv()
    const store = new Store(kv)
    await store.putOverrides({ enabled: true, style: "caveman", language: "Esperanto", model: "m" })
    expect(await store.getOverrides()).toEqual({ enabled: true, style: "caveman", language: "Esperanto", model: "m" })
    kv.data.set("overrides", { style: "formal", language: "", model: 3 })
    expect(await store.getOverrides()).toEqual({})
  })

  it("lists every session's latest pointer, including ones held in memory", async () => {
    const kv = new MemoryKv()
    const store = new Store(kv)
    await store.putRewrite("a", "ma", record)
    kv.failWrites = true
    await store.putRewrite("b", "mb", record)
    expect(Object.fromEntries(await store.latestPointers())).toEqual({ a: "ma", b: "mb" })
  })

  it("deletes one record and keeps the latest pointer", async () => {
    const store = new Store(new MemoryKv())
    await store.putRewrite("s", "m", record)
    await store.deleteRewrite("s", "m")
    expect(await store.getRewrite("s", "m")).toBeUndefined()
    expect(await store.getLatest("s")).toBe("m")
  })
})
