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
    expect(await store.getLatestPointer("ses_1")).toEqual({ messageID: "msg_1" })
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
    expect(await store.getLatestPointer("s")).toEqual({ messageID: "m2" })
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
    expect(await store.getLatestPointer("a")).toBeUndefined()
    expect(await store.getRewrite("b", "m2")).toEqual(record)
  })

  it("does not throw when storage reads fail", async () => {
    const kv = new MemoryKv()
    kv.get = async () => {
      throw new Error("unreadable")
    }
    const store = new Store(kv)
    expect(await store.getLatestPointer("s")).toBeUndefined()
  })

  it("round-trips the rewrite overrides and drops invalid stored ones", async () => {
    const kv = new MemoryKv()
    const store = new Store(kv)
    await store.putOverrides({ enabled: true, style: "caveman", language: "Esperanto", model: "m" })
    expect(await store.getOverrides()).toEqual({ enabled: true, style: "caveman", language: "Esperanto", model: "m" })
    kv.data.set("overrides", { style: "formal", language: "", model: 3 })
    expect(await store.getOverrides()).toEqual({})
  })

  it("stores the owner's directory with the pointer and still reads a legacy string pointer", async () => {
    const kv = new MemoryKv()
    const store = new Store(kv)
    await store.putRewrite("a", "ma", record, "/work/a")
    expect(kv.data.get("session/a/latest")).toEqual({ messageID: "ma", directory: "/work/a" })
    expect(await store.getLatestPointer("a")).toEqual({ messageID: "ma", directory: "/work/a" })
    kv.data.set("session/old/latest", "mo")
    expect(await store.getLatestPointer("old")).toEqual({ messageID: "mo" })
    kv.data.set("session/bad/latest", { directory: "/x" })
    expect(await store.getLatestPointer("bad")).toBeUndefined()
    kv.data.set("session/num/latest", 4)
    expect(await store.getLatestPointer("num")).toBeUndefined()
  })
})
