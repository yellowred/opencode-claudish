import { describe, expect, it } from "vitest"
import type { RewriteStatus } from "../src/protocol.js"
import { STUB_PREFIX, StubProvider, type RewriteProvider, type RewriteRequest } from "../src/server/provider.js"
import { Service } from "../src/server/service.js"
import { Store } from "../src/server/store.js"
import { BufferedTextSource } from "../src/server/text.js"
import { deferred, flush, MemoryKv, stepEnded, textEnded, type Deferred } from "./helpers.js"

function setup(provider: RewriteProvider = new StubProvider(), options: Record<string, unknown> = {}) {
  const kv = new MemoryKv()
  const store = new Store(kv)
  const text = new BufferedTextSource()
  const published: Array<[string, string, RewriteStatus]> = []
  let stateEvents = 0
  const service = new Service({
    store,
    text,
    feed: text,
    options,
    provider: () => provider,
    publishRewrite: (sessionID, messageID, status) => void published.push([sessionID, messageID, status]),
    publishState: () => void stateEvents++,
    now: () => 1000,
  })
  const answer = async (sessionID: string, messageID: string, body: string, finish = "stop") => {
    await service.handleEvent(textEnded(sessionID, messageID, 0, body))
    await service.handleEvent(stepEnded(sessionID, messageID, finish))
  }
  return { kv, store, service, published, answer, stateEvents: () => stateEvents }
}

/** Provider whose calls stay open until the test resolves them. */
class Gated implements RewriteProvider {
  readonly id = "gated"
  readonly calls: Array<{ request: RewriteRequest; gate: Deferred<string> }> = []
  rewrite(request: RewriteRequest) {
    const gate = deferred<string>()
    this.calls.push({ request, gate })
    return new Promise<{ text: string }>((resolve, reject) => {
      request.signal.addEventListener("abort", () => reject(request.signal.reason ?? new Error("aborted")), { once: true })
      gate.promise.then((text) => resolve({ text }), reject)
    })
  }
}

describe("Service completion handling", () => {
  it("produces exactly one rewrite per assistant message", async () => {
    const { service, answer, published } = setup()
    await service.init()
    await answer("s", "m1", "The deployment finished and all checks passed.")
    await service.handleEvent(stepEnded("s", "m1"))
    await flush()
    expect(await service.getRewrite({ sessionID: "s" })).toEqual({
      status: "ready",
      messageID: "m1",
      text: `${STUB_PREFIX} The deployment finished and all checks passed.`,
      label: "stub",
    })
    expect(service.counters.scheduled).toBe(1)
    expect(service.counters.skippedDuplicate).toBe(1)
    expect(published.map(([, , status]) => status)).toEqual(["pending", "ready"])
  })

  it.each(["error", "content-filter", "length"])("skips a step that finished with %s", async (finish) => {
    const { service, answer } = setup()
    await answer("s", "m", "text", finish)
    await flush()
    expect(await service.getRewrite({ sessionID: "s" })).toEqual({ status: "none" })
    expect(service.counters.skippedFinish).toBe(1)
  })

  it("records nothing for a step with no text and does not move the latest pointer", async () => {
    const { service, answer } = setup()
    await answer("s", "m1", "first answer")
    await flush()
    await service.handleEvent(stepEnded("s", "m2", "tool-calls"))
    await flush()
    expect((await service.getRewrite({ sessionID: "s" })).messageID).toBe("m1")
    expect(service.counters.skippedNoText).toBe(1)
  })

  it("does not re-run a message already stored, even in a fresh service", async () => {
    const first = setup()
    await first.answer("s", "m", "hello there")
    await flush()
    const text = new BufferedTextSource()
    const second = new Service({
      store: first.store,
      text,
      feed: text,
      options: {},
      provider: () => new StubProvider(),
      publishRewrite: () => {},
      publishState: () => {},
    })
    await second.handleEvent(textEnded("s", "m", 0, "hello there"))
    await second.handleEvent(stepEnded("s", "m"))
    expect(second.counters.scheduled).toBe(0)
    expect(second.counters.skippedDuplicate).toBe(1)
  })

  it("ignores completions while disabled", async () => {
    const { service, answer } = setup(new StubProvider(), { enabled: false })
    await answer("s", "m", "text")
    expect(service.counters.skippedDisabled).toBe(1)
    expect(await service.getRewrite({ sessionID: "s" })).toEqual({ status: "none" })
  })
})

describe("Service location filter", () => {
  function located(directory: string) {
    const text = new BufferedTextSource()
    const service = new Service({
      store: new Store(new MemoryKv()),
      text,
      feed: text,
      options: {},
      location: directory,
      provider: () => new StubProvider(),
      publishRewrite: () => {},
      publishState: () => {},
    })
    return service
  }
  const at = (directory: string | undefined, event: { type: string; data: unknown }) => ({
    ...event,
    ...(directory === undefined ? {} : { location: { directory } }),
  })

  it("ignores events stamped with another location", async () => {
    const service = located("/work/a")
    await service.handleEvent(at("/work/b", textEnded("s", "m", 0, "other project")))
    await service.handleEvent(at("/work/b", stepEnded("s", "m")))
    await flush()
    expect(service.counters.scheduled).toBe(0)
    expect(service.counters.skippedOtherLocation).toBe(2)
  })

  it("handles events of its own location and events without a location", async () => {
    const service = located("/work/a")
    await service.handleEvent(at("/work/a", textEnded("s", "m", 0, "mine")))
    await service.handleEvent(at("/work/a", stepEnded("s", "m")))
    await service.handleEvent(at(undefined, { type: "session.deleted", data: { sessionID: "other" } }))
    await flush()
    expect(service.counters.scheduled).toBe(1)
    expect(service.counters.skippedOtherLocation).toBe(0)
  })
})

describe("Service failures", () => {
  it.each([
    ["timeout", "the rewrite timed out"],
    ["unreachable", "the rewrite provider could not be reached"],
    ["empty", "the provider returned an empty rewrite"],
  ] as const)("stores a failed record for an injected %s", async (fail, reason) => {
    const { service, answer, published } = setup(new StubProvider({ fail }))
    await answer("s", "m", "text")
    await flush()
    expect(await service.getRewrite({ sessionID: "s" })).toEqual({ status: "failed", messageID: "m", reason })
    expect(published.at(-1)?.[2]).toBe("failed")
  })

  it("keeps a failed record until a retry, which reschedules and can succeed", async () => {
    let fail = true
    const provider: RewriteProvider = {
      id: "flaky",
      rewrite: (request) => new StubProvider(fail ? { fail: "timeout" } : {}).rewrite(request),
    }
    const { service, answer } = setup(provider)
    await answer("s", "m", "retry me")
    await flush()
    expect((await service.getRewrite({ sessionID: "s", messageID: "m" })).status).toBe("failed")
    fail = false
    const retried = await service.getRewrite({ sessionID: "s", messageID: "m", retry: true })
    expect(retried.status).toBe("pending")
    await flush()
    expect((await service.getRewrite({ sessionID: "s", messageID: "m" })).status).toBe("ready")
  })
})

describe("Service scheduling and staleness", () => {
  it("aborts a running job for a newer message and never commits it", async () => {
    const gated = new Gated()
    const { service, answer } = setup(gated)
    await answer("s", "m1", "older")
    await flush()
    await answer("s", "m2", "newer")
    await flush()
    expect(gated.calls[0]?.request.signal.aborted).toBe(true)
    expect(gated.calls).toHaveLength(2)
    gated.calls[0]?.gate.resolve("late rewrite of m1")
    gated.calls[1]?.gate.resolve("rewrite of m2")
    await flush()
    expect(await service.getRewrite({ sessionID: "s" })).toMatchObject({ status: "ready", messageID: "m2", text: "rewrite of m2" })
    expect((await service.getRewrite({ sessionID: "s", messageID: "m1" })).status).not.toBe("ready")
    expect(service.counters.discardedStale).toBe(1)
  })

  it("discards a result that completes after the session was deleted", async () => {
    const gated = new Gated()
    const { service, answer, store, published } = setup(gated)
    await answer("s", "m", "text")
    await flush()
    await service.handleEvent({ type: "session.deleted", data: { sessionID: "s" } })
    gated.calls[0]?.gate.resolve("too late")
    await flush()
    expect(await store.getRewrite("s", "m")).toBeUndefined()
    expect(await service.getRewrite({ sessionID: "s" })).toEqual({ status: "none" })
    expect(published.at(-1)?.[2]).toBe("none")
  })

  it("drops stored rewrites and aborts jobs when a revert is committed", async () => {
    const gated = new Gated()
    const { service, answer, store } = setup(gated)
    await answer("s", "m1", "first")
    await flush()
    gated.calls[0]?.gate.resolve("done m1")
    await flush()
    await answer("s", "m2", "second")
    await flush()
    await service.handleEvent({ type: "session.revert.committed", data: { sessionID: "s", to: "m1" } })
    expect(gated.calls[1]?.request.signal.aborted).toBe(true)
    expect(await store.getRewrite("s", "m1")).toBeUndefined()
    expect(await service.getRewrite({ sessionID: "s" })).toEqual({ status: "none" })
  })

  it("keeps a stale write from surviving when the session is deleted during the storage write", async () => {
    const gated = new Gated()
    const { service, answer, kv } = setup(gated)
    await answer("s", "m", "text")
    await flush()
    const originalSet = kv.set.bind(kv)
    kv.set = async (key, value) => {
      await service.handleEvent({ type: "session.deleted", data: { sessionID: "s" } })
      await originalSet(key, value)
    }
    gated.calls[0]?.gate.resolve("rewrite")
    await flush()
    await flush()
    expect([...kv.data.keys()].filter((key) => key.includes("/s/") || key.startsWith("session/s"))).toEqual([])
  })

  it("runs one provider call at a time across sessions", async () => {
    const gated = new Gated()
    const { service, answer } = setup(gated)
    await answer("a", "ma", "one")
    await answer("b", "mb", "two")
    await flush()
    expect(gated.calls).toHaveLength(1)
    gated.calls[0]?.gate.resolve("first")
    await flush()
    expect(gated.calls).toHaveLength(2)
    expect(await service.getRewrite({ sessionID: "a" })).toMatchObject({ status: "ready" })
  })

  it("shows pending for the latest message while its job runs", async () => {
    const gated = new Gated()
    const { service, answer } = setup(gated)
    await answer("s", "m", "text")
    await flush()
    expect(await service.getRewrite({ sessionID: "s" })).toEqual({ status: "pending", messageID: "m", startedAt: 1000 })
  })

  it("clears the pending state of a waiting job that a newer message replaced", async () => {
    const gated = new Gated()
    const { service, answer, published } = setup(gated)
    await answer("a", "ma", "one")
    await flush()
    await answer("b", "mb1", "two")
    await answer("b", "mb2", "three")
    await flush()
    expect(published.filter(([, id, status]) => id === "mb1" && status === "none")).toHaveLength(1)
    expect(published.filter(([, id, status]) => id === "mb2" && status === "pending")).toHaveLength(1)
  })
})

describe("Service overrides", () => {
  it("applies an override over the option and publishes a state update", async () => {
    const { service, stateEvents } = setup(new StubProvider(), { enabled: true })
    await service.init()
    const state = await service.setOverride({ enabled: false })
    expect(state.settings.enabled).toBe(false)
    expect(state.provenance.enabled).toBe("override")
    expect(stateEvents()).toBe(1)
    const reset = await service.resetOverrides()
    expect(reset.provenance.enabled).toBe("option")
    expect(stateEvents()).toBe(2)
  })

  it("persists overrides across a restart", async () => {
    const first = setup()
    await first.service.setOverride({ enabled: false })
    const text = new BufferedTextSource()
    const second = new Service({
      store: first.store,
      text,
      options: {},
      provider: () => undefined,
      publishRewrite: () => {},
      publishState: () => {},
    })
    await second.init()
    expect(second.getState().settings.enabled).toBe(false)
  })

  it("aborts running work and clears pending state when disabled", async () => {
    const gated = new Gated()
    const { service, answer, store, published } = setup(gated)
    await answer("s", "m", "text")
    await flush()
    await service.setOverride({ enabled: false })
    expect(gated.calls[0]?.request.signal.aborted).toBe(true)
    gated.calls[0]?.gate.resolve("late")
    await flush()
    expect(await store.getRewrite("s", "m")).toBeUndefined()
    expect(published.at(-1)?.[2]).toBe("none")
  })

  it("does not schedule on demand while disabled", async () => {
    const { service, answer } = setup()
    await answer("s", "m", "text")
    await flush()
    await service.setOverride({ enabled: false })
    expect(await service.getRewrite({ sessionID: "s", messageID: "other" })).toEqual({
      status: "skipped",
      messageID: "other",
      reason: "claudish is off",
    })
  })
})

describe("Service get-or-schedule", () => {
  it("schedules a message that arrived while disabled once it is enabled", async () => {
    const { service, answer } = setup(new StubProvider(), { enabled: false })
    await answer("s", "m", "late bloomer")
    await service.setOverride({ enabled: true })
    const view = await service.getRewrite({ sessionID: "s", messageID: "m" })
    expect(view.status).toBe("pending")
    await flush()
    expect((await service.getRewrite({ sessionID: "s", messageID: "m" })).text).toContain("late bloomer")
  })

  it("reports unavailable text for a message it never saw", async () => {
    const { service } = setup()
    expect(await service.getRewrite({ sessionID: "s", messageID: "ghost" })).toEqual({
      status: "skipped",
      messageID: "ghost",
      reason: "the message text is no longer available",
    })
  })

  it("returns none for a session with no rewrites", async () => {
    const { service } = setup()
    expect(await service.getRewrite({ sessionID: "empty" })).toEqual({ status: "none" })
  })
})

describe("Service disposal", () => {
  it("cancels running jobs", async () => {
    const gated = new Gated()
    const { service, answer } = setup(gated)
    await answer("s", "m", "text")
    await flush()
    service.dispose()
    expect(gated.calls[0]?.request.signal.aborted).toBe(true)
  })
})
