import { describe, expect, it, vi } from "vitest"
import { SHORT_REASON, type RewriteStatus } from "../src/protocol.js"
import { labelFor } from "../src/core/labels.js"
import { ProviderError, STUB_PREFIX, StubProvider, type RewriteProvider, type RewriteRequest } from "../src/server/provider.js"
import { AnthropicProvider } from "../src/server/anthropic.js"
import { REMOTE_STATE_EVENT } from "../src/server/events.js"
import type { PublishDetail } from "../src/server/service.js"
import { NO_MODEL_REASON, NOT_OWNER_REASON, OVERRIDE_POLL_MS, Service, type ServiceDeps } from "../src/server/service.js"
import { Store } from "../src/server/store.js"
import { BufferedTextSource, type TextSource } from "../src/server/text.js"
import { deferred, flush, MemoryKv, stepEnded, textEnded, type Deferred } from "./helpers.js"

const DEFAULT_LABEL = labelFor("")

function setup(
  provider: RewriteProvider = new StubProvider(),
  extra: Record<string, unknown> = {},
  deps: Partial<ServiceDeps> = {},
) {
  const options = { minChars: 0, ...extra }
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
    ...deps,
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
      label: DEFAULT_LABEL,
      provider: "stub",
      model: "stub",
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
    await service.handleEvent(stepEnded("s", "m2"))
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
      options: { minChars: 0 },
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
      options: { minChars: 0 },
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
    expect(await service.getRewrite({ sessionID: "s" })).toEqual({
      status: "failed",
      messageID: "m",
      reason,
      provider: "stub",
      model: "stub",
    })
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

/** Provider that records each request and answers with the system prompt's first words. */
class Recorder implements RewriteProvider {
  readonly id = "recorder"
  readonly requests: RewriteRequest[] = []
  failWith: ProviderError | undefined
  async rewrite(request: RewriteRequest) {
    this.requests.push(request)
    if (this.failWith) throw this.failWith
    return { text: `rewrite ${this.requests.length}` }
  }
}

const LONG = "This answer is long enough to pass a small prose threshold, so it should be rewritten."

describe("Service prose gate", () => {
  it("stores a skipped record for a short answer, publishes it, and never calls the provider", async () => {
    const recorder = new Recorder()
    const { service, answer, published } = setup(recorder, { minChars: 50 })
    await answer("s", "m", "too short")
    await flush()
    expect(await service.getRewrite({ sessionID: "s" })).toEqual({
      status: "skipped",
      messageID: "m",
      reason: SHORT_REASON,
      provider: "stub",
      model: "stub",
    })
    expect(recorder.requests).toHaveLength(0)
    expect(published.map(([, , status]) => status)).toEqual(["skipped"])
    expect(service.counters.skippedShort).toBe(1)
  })

  it("does not count fenced code toward the threshold", async () => {
    const { service, answer } = setup(new Recorder(), { minChars: 30 })
    await answer("s", "m", `short\n\`\`\`\n${"x".repeat(200)}\n\`\`\``)
    expect((await service.getRewrite({ sessionID: "s" })).status).toBe("skipped")
  })

  it("lets a retry override the gate, even while claudish is off", async () => {
    const recorder = new Recorder()
    const { service, answer } = setup(recorder, { minChars: 50 })
    await answer("s", "m", "too short")
    await flush()
    await service.setOverride({ enabled: false })
    expect((await service.getRewrite({ sessionID: "s" })).status).toBe("skipped")
    expect((await service.getRewrite({ sessionID: "s", retry: true })).status).toBe("pending")
    await flush()
    expect(await service.getRewrite({ sessionID: "s" })).toMatchObject({ status: "ready", text: "rewrite 1" })
  })

  it("applies the gate to an on-demand rewrite that is not a retry", async () => {
    const { service, answer } = setup(new Recorder(), { minChars: 50, enabled: false })
    await answer("s", "m", "too short")
    await service.setOverride({ enabled: true })
    expect(await service.getRewrite({ sessionID: "s", messageID: "m" })).toMatchObject({ status: "skipped", reason: SHORT_REASON })
  })

  it("cancels the session's running rewrite when a newer short answer arrives", async () => {
    const gated = new Gated()
    const { service, answer } = setup(gated, { minChars: 50 })
    await answer("s", "m1", LONG)
    await flush()
    await answer("s", "m2", "short")
    await flush()
    expect(gated.calls[0]?.request.signal.aborted).toBe(true)
    gated.calls[0]?.gate.resolve("late")
    await flush()
    expect(await service.getRewrite({ sessionID: "s" })).toMatchObject({ status: "skipped", messageID: "m2" })
  })
})

describe("Service prompt, label and failures", () => {
  it("passes the built system prompt, with question and prompt file, and stores the label", async () => {
    const recorder = new Recorder()
    const { service, answer } = setup(recorder, { style: "tldr", language: "Esperanto", promptFile: "/p.txt" }, {
      question: { find: async (sessionID, messageID) => `asked in ${sessionID}/${messageID}` },
      readFile: async (path) => (path === "/p.txt" ? "Custom prompt.\n" : undefined),
    })
    await answer("s", "m", "The answer.")
    await flush()
    const request = recorder.requests[0]
    expect(request?.text).toBe("The answer.")
    expect(request?.system.startsWith("Custom prompt.\n\nThe text you are given")).toBe(true)
    expect(request?.system).toContain('the user asked the assistant: "asked in s/m".')
    expect(await service.getRewrite({ sessionID: "s" })).toMatchObject({
      status: "ready",
      label: labelFor("tldr", "Esperanto"),
    })
  })

  it("falls back to the style prompt when the prompt file is unreadable and proceeds without a question", async () => {
    const recorder = new Recorder()
    const { answer } = setup(recorder, { style: "caveman", promptFile: "/missing" }, { question: { find: async () => undefined }, readFile: async () => undefined })
    await answer("s", "m", "The answer.")
    await flush()
    expect(recorder.requests[0]?.system).toContain("caveman speak")
    expect(recorder.requests[0]?.system).not.toContain("For context")
  })

  it("maps the new provider failures to user-facing reasons", async () => {
    const recorder = new Recorder()
    const { service, answer } = setup(recorder, { model: "gemma" })
    const cases: Array<[ProviderError, string]> = [
      [new ProviderError("model_missing", "x"), "the model gemma is not pulled; run: ollama pull gemma"],
      [new ProviderError("truncated", "x"), "the rewrite hit the model's output limit"],
      [new ProviderError("truncated", "x", "the message is longer than gemma's context window"), "the message is longer than gemma's context window"],
      [new ProviderError("provider_error", "x"), "the provider returned an error"],
    ]
    for (const [index, [error, reason]] of cases.entries()) {
      recorder.failWith = error
      await answer("s", `m${index}`, "text")
      await flush()
      expect(await service.getRewrite({ sessionID: "s" })).toMatchObject({ status: "failed", reason })
    }
  })

  it("skips an ollama rewrite until a model is set, then reschedules on the model override", async () => {
    const recorder = new Recorder()
    const { service, answer } = setup(recorder, { provider: "ollama" })
    await answer("s", "m", "text")
    await flush()
    expect(await service.getRewrite({ sessionID: "s" })).toMatchObject({ status: "skipped", reason: NO_MODEL_REASON })
    expect(service.counters.skippedNoModel).toBe(1)
    expect(recorder.requests).toHaveLength(0)
    expect((await service.getRewrite({ sessionID: "s", retry: true })).status).toBe("skipped")

    await service.setOverride({ model: "gemma" })
    await flush()
    expect(recorder.requests).toHaveLength(1)
    expect(recorder.requests[0]?.model).toBe("gemma")
    expect(await service.getRewrite({ sessionID: "s" })).toMatchObject({ status: "ready", model: "gemma" })
  })
})

describe("Service override changes", () => {
  it("reschedules the newest message of every session when the style changes", async () => {
    const recorder = new Recorder()
    const { service, answer } = setup(recorder)
    await answer("a", "a1", "first")
    await flush()
    await answer("a", "a2", "second")
    await flush()
    await answer("b", "b1", "third")
    await flush()
    expect(recorder.requests).toHaveLength(3)

    await service.setOverride({ style: "5y" })
    await flush()
    await flush()
    expect(recorder.requests).toHaveLength(5)
    expect(recorder.requests.slice(3).map((request) => request.text).sort()).toEqual(["second", "third"])
    expect(recorder.requests.slice(3).every((request) => request.system.includes("five-year-old"))).toBe(true)
    expect(await service.getRewrite({ sessionID: "a" })).toMatchObject({ status: "ready", messageID: "a2", label: labelFor("5y") })
    expect(await service.getRewrite({ sessionID: "a", messageID: "a1" })).toMatchObject({ status: "ready", text: "rewrite 1" })
    expect(service.counters.rescheduled).toBe(2)
  })

  it("reschedules for language, model and reset, but not for enabled or unchanged values", async () => {
    const recorder = new Recorder()
    const { service, answer } = setup(recorder)
    await answer("s", "m", "text")
    await flush()
    const count = () => recorder.requests.length
    await service.setOverride({ language: "French" })
    await flush()
    expect(count()).toBe(2)
    await service.setOverride({ language: "French" })
    await flush()
    expect(count()).toBe(2)
    await service.setOverride({ model: "x" })
    await flush()
    expect(count()).toBe(3)
    await service.setOverride({ enabled: true })
    await flush()
    expect(count()).toBe(3)
    await service.resetOverrides()
    await flush()
    expect(count()).toBe(4)
  })

  it("clears an override with an empty string", async () => {
    const { service } = setup(new Recorder(), { style: "tldr" })
    await service.setOverride({ style: "caveman", language: "French", model: "x" })
    expect(service.getState().settings).toMatchObject({ style: "caveman", language: "French", model: "x" })
    const cleared = await service.setOverride({ style: "", language: "", model: "" })
    expect(cleared.settings).toMatchObject({ style: "tldr", language: "", model: "stub" })
    expect(cleared.provenance).toMatchObject({ style: "option", language: "default", model: "default" })
  })

  it("keeps the existing rewrite when the text is no longer available", async () => {
    const recorder = new Recorder()
    const kv = new MemoryKv()
    const store = new Store(kv)
    await store.putRewrite("s", "m", { status: "ready", text: "old", label: "old", provider: "stub", model: "stub", at: 1 })
    const text = new BufferedTextSource()
    const service = new Service({
      store,
      text,
      options: { minChars: 0 },
      provider: () => recorder,
      publishRewrite: () => {},
      publishState: () => {},
    })
    await service.init()
    await service.setOverride({ style: "tldr" })
    await flush()
    expect(recorder.requests).toHaveLength(0)
    expect(await service.getRewrite({ sessionID: "s" })).toMatchObject({ status: "ready", text: "old" })
  })

  it("does not reschedule while disabled", async () => {
    const recorder = new Recorder()
    const { service, answer } = setup(recorder)
    await answer("s", "m", "text")
    await flush()
    await service.setOverride({ enabled: false })
    await service.setOverride({ style: "tldr" })
    await flush()
    expect(recorder.requests).toHaveLength(1)
  })

  it("supersedes a running rewrite of the same message", async () => {
    const gated = new Gated()
    const { service, answer } = setup(gated)
    await answer("s", "m", "text")
    await flush()
    await service.setOverride({ style: "tldr" })
    await flush()
    expect(gated.calls).toHaveLength(2)
    expect(gated.calls[0]?.request.signal.aborted).toBe(true)
    gated.calls[0]?.gate.resolve("stale rewrite")
    gated.calls[1]?.gate.resolve("tldr rewrite")
    await flush()
    expect(await service.getRewrite({ sessionID: "s" })).toMatchObject({ status: "ready", text: "tldr rewrite" })
  })
})

describe("Service multi-step turns", () => {
  const NARRATION = "I will now inspect the repository and then change the file. ".repeat(6)
  const FINAL = "The change is made and every check passes now."

  it("rewrites only the final step of a turn that has its own id per step", async () => {
    const recorder = new Recorder()
    const { service, answer, published } = setup(recorder)
    await answer("s", "m1", NARRATION, "tool-calls")
    await answer("s", "m2", FINAL)
    await flush()
    expect(recorder.requests.map((request) => request.text)).toEqual([FINAL])
    expect(service.counters.skippedToolStep).toBe(1)
    expect(service.counters.scheduled).toBe(1)
    expect(published.every(([, id]) => id === "m2")).toBe(true)
    expect(await service.getRewrite({ sessionID: "s" })).toMatchObject({ status: "ready", messageID: "m2" })
    expect(await service.getRewrite({ sessionID: "s", messageID: "m1" })).toMatchObject({ status: "skipped" })
  })

  it.each([
    ["restarting", [0, 0]],
    ["continuing", [0, 1]],
  ] as const)("rewrites only the final text of a shared id whose ordinals are %s", async (_name, ordinals) => {
    const recorder = new Recorder()
    const { service } = setup(recorder)
    await service.handleEvent(textEnded("s", "m", ordinals[0], NARRATION))
    await service.handleEvent(stepEnded("s", "m", "tool-calls"))
    await service.handleEvent(textEnded("s", "m", ordinals[1], FINAL))
    await service.handleEvent(stepEnded("s", "m", "stop"))
    await flush()
    expect(recorder.requests.map((request) => request.text)).toEqual([FINAL])
    expect(service.counters.skippedToolStep).toBe(1)
  })

  it("records nothing when tool steps are followed by a failed step", async () => {
    const recorder = new Recorder()
    const { service, answer, kv } = setup(recorder)
    await answer("s", "m1", NARRATION, "tool-calls")
    await service.handleEvent(textEnded("s", "m2", 0, "partial"))
    await service.handleEvent({ type: "session.step.failed", data: { sessionID: "s", assistantMessageID: "m2" } })
    await flush()
    expect(recorder.requests).toHaveLength(0)
    expect([...kv.data.keys()]).toEqual([])
    expect(await service.getRewrite({ sessionID: "s" })).toEqual({ status: "none" })
  })

  it("stores a skipped record for the final id when the final step is short", async () => {
    const recorder = new Recorder()
    const { service, answer } = setup(recorder, { minChars: 50 })
    await answer("s", "m1", NARRATION, "tool-calls")
    await answer("s", "m2", "Done.")
    await flush()
    expect(recorder.requests).toHaveLength(0)
    expect(await service.getRewrite({ sessionID: "s" })).toMatchObject({ status: "skipped", messageID: "m2", reason: SHORT_REASON })
  })

  it("handles a duplicate stop for one id once", async () => {
    const recorder = new Recorder()
    const { service, answer } = setup(recorder)
    await answer("s", "m", FINAL)
    await service.handleEvent(stepEnded("s", "m"))
    await flush()
    expect(recorder.requests).toHaveLength(1)
    expect(service.counters.skippedDuplicate).toBe(1)
  })

  it.each([
    ["missing", undefined],
    ["empty", ""],
  ])("keeps the text of a %s finish and lets a later stop admit it", async (_name, finish) => {
    const recorder = new Recorder()
    const { service } = setup(recorder)
    await service.handleEvent(textEnded("s", "m", 0, FINAL))
    await service.handleEvent({ type: "session.step.ended", data: { sessionID: "s", assistantMessageID: "m", ...(finish === undefined ? {} : { finish }) } })
    await flush()
    expect(recorder.requests).toHaveLength(0)
    expect(service.counters.skippedAmbiguousFinish).toBe(1)
    expect(await service.getRewrite({ sessionID: "s" })).toEqual({ status: "none" })
    await service.handleEvent(stepEnded("s", "m"))
    await flush()
    expect(recorder.requests.map((request) => request.text)).toEqual([FINAL])
    expect(service.counters.skippedDuplicate).toBe(0)
  })

  it("lets /claudish retry rewrite a message whose finish was ambiguous", async () => {
    const recorder = new Recorder()
    const { service } = setup(recorder)
    await service.handleEvent(textEnded("s", "m", 0, FINAL))
    await service.handleEvent({ type: "session.step.ended", data: { sessionID: "s", assistantMessageID: "m" } })
    expect((await service.getRewrite({ sessionID: "s", messageID: "m", retry: true })).status).toBe("pending")
    await flush()
    expect(recorder.requests).toHaveLength(1)
  })
})

describe("Service session ownership", () => {
  const A = "/work/a"
  const B = "/work/b"
  const at = (directory: string, event: { type: string; data: unknown }) => ({ ...event, location: { directory } })

  /** One instance per location over a shared key-value store; `takes` records every text read. */
  function instance(kv: MemoryKv, location: string, provider: RewriteProvider, extra: Partial<ServiceDeps> = {}) {
    const buffered = new BufferedTextSource()
    const takes: string[] = []
    const text: TextSource = {
      take: async (sessionID, messageID) => {
        takes.push(`${sessionID}/${messageID}`)
        return buffered.take(sessionID, messageID)
      },
    }
    const service = new Service({
      store: new Store(kv),
      text,
      feed: buffered,
      options: { minChars: 0 },
      location,
      provider: () => provider,
      publishRewrite: () => {},
      publishState: () => {},
      now: () => 1000,
      ...extra,
    })
    const answer = async (sessionID: string, messageID: string, body: string) => {
      await service.handleEvent(at(location, textEnded(sessionID, messageID, 0, body)))
      await service.handleEvent(at(location, stepEnded(sessionID, messageID)))
      await flush()
    }
    return { service, answer, takes, buffered }
  }

  it("stamps the owner's directory on the latest pointer", async () => {
    const kv = new MemoryKv()
    const a = instance(kv, A, new Recorder())
    await a.answer("s", "m", "text")
    expect(kv.data.get("session/s/latest")).toEqual({ messageID: "m", directory: A })
  })

  it("reschedules only the sessions this process admitted and this location owns", async () => {
    const kv = new MemoryKv()
    const recorderA = new Recorder()
    const a = instance(kv, A, recorderA)
    const b = instance(kv, B, new Recorder())
    await a.answer("sa", "ma", "answer in a")
    await b.answer("sb", "mb", "answer in b")
    expect(await a.service.getRewrite({ sessionID: "sb" })).toMatchObject({ status: "ready", messageID: "mb" })
    recorderA.requests.length = 0
    a.takes.length = 0

    await a.service.setOverride({ style: "5y" })
    await flush()
    await flush()
    expect(recorderA.requests.map((request) => request.text)).toEqual(["answer in a"])
    expect(a.takes).toEqual(["sa/ma"])
    expect(a.service.counters.rescheduled).toBe(1)
    expect(a.service.counters.rescheduleNotOwner).toBe(1)
  })

  it("does not reschedule a session whose pointer moved to another location", async () => {
    const kv = new MemoryKv()
    const recorder = new Recorder()
    const a = instance(kv, A, recorder)
    await a.answer("s", "m", "text")
    recorder.requests.length = 0
    kv.data.set("session/s/latest", { messageID: "m", directory: B })
    await a.service.setOverride({ style: "tldr" })
    await flush()
    expect(recorder.requests).toHaveLength(0)
    expect(a.service.counters.rescheduleNotOwner).toBe(1)
  })

  it("never reads text for a session that only exists in storage", async () => {
    const kv = new MemoryKv()
    kv.data.set("session/old/latest", { messageID: "mo", directory: A })
    kv.data.set("rewrite/old/mo", { status: "ready", text: "r", provider: "stub", model: "stub", at: 1 })
    const recorder = new Recorder()
    const a = instance(kv, A, recorder)
    await a.service.setOverride({ style: "tldr" })
    await flush()
    expect(a.takes).toEqual([])
    expect(recorder.requests).toHaveLength(0)
  })

  it("lets neither location reschedule a legacy pointer, but lets one claim it on demand", async () => {
    const kv = new MemoryKv()
    kv.data.set("session/L/latest", "mL")
    kv.data.set("rewrite/L/mL", { status: "failed", reason: "x", provider: "stub", model: "stub", at: 1 })
    const recorderA = new Recorder()
    const a = instance(kv, A, recorderA)
    const b = instance(kv, B, new Recorder())
    await a.buffered.observe({ kind: "textEnded", sessionID: "L", assistantMessageID: "mL", ordinal: 0, text: "legacy text" })
    await b.buffered.observe({ kind: "textEnded", sessionID: "L", assistantMessageID: "mL", ordinal: 0, text: "legacy text" })

    expect((await a.service.getRewrite({ sessionID: "L" })).status).toBe("failed")
    expect((await b.service.getRewrite({ sessionID: "L" })).status).toBe("failed")
    a.takes.length = 0
    await a.service.setOverride({ style: "tldr" })
    await flush()
    expect(a.takes).toEqual([])
    expect(a.service.counters.rescheduleNotOwner).toBe(1)
    expect(recorderA.requests).toHaveLength(0)

    expect((await a.service.getRewrite({ sessionID: "L", retry: true })).status).toBe("pending")
    await flush()
    expect(kv.data.get("session/L/latest")).toEqual({ messageID: "mL", directory: A })
    expect(await b.service.getRewrite({ sessionID: "L", messageID: "mNext" })).toEqual({
      status: "skipped",
      messageID: "mNext",
      reason: NOT_OWNER_REASON,
    })
  })

  it("refuses on-demand admission for a session owned elsewhere and writes nothing", async () => {
    const kv = new MemoryKv()
    kv.data.set("session/s/latest", { messageID: "m", directory: B })
    kv.data.set("rewrite/s/m", { status: "failed", reason: "x", provider: "stub", model: "stub", at: 1 })
    const recorder = new Recorder()
    const a = instance(kv, A, recorder)
    await a.buffered.observe({ kind: "textEnded", sessionID: "s", assistantMessageID: "m2", ordinal: 0, text: "t" })
    const before = JSON.stringify([...kv.data])
    const expected = (messageID: string) => ({ status: "skipped", messageID, reason: NOT_OWNER_REASON })
    expect(await a.service.getRewrite({ sessionID: "s", retry: true })).toEqual(expected("m"))
    expect(await a.service.getRewrite({ sessionID: "s", messageID: "m2" })).toEqual(expected("m2"))
    expect(a.service.counters.skippedNotOwner).toBe(2)
    expect(recorder.requests).toHaveLength(0)
    expect(JSON.stringify([...kv.data])).toBe(before)
  })

  it("keeps the old record when a rescheduled attempt is aborted", async () => {
    const kv = new MemoryKv()
    const gated = new Gated()
    const a = instance(kv, A, gated)
    await a.answer("s", "m", "text")
    gated.calls[0]?.gate.resolve("first rewrite")
    await flush()
    await a.service.setOverride({ style: "tldr" })
    await flush()
    expect(gated.calls).toHaveLength(2)
    expect(await a.service.getRewrite({ sessionID: "s" })).toMatchObject({ status: "pending" })
    await a.service.setOverride({ enabled: false })
    await flush()
    expect(await a.service.getRewrite({ sessionID: "s" })).toMatchObject({ status: "ready", text: "first rewrite" })
  })

  it("does not let a reschedule pass that waited on the text replace a newer answer", async () => {
    const kv = new MemoryKv()
    const recorder = new Recorder()
    const gate = deferred<void>()
    let hold = false
    const buffered = new BufferedTextSource()
    const text: TextSource = {
      take: async (sessionID, messageID) => {
        if (hold) {
          hold = false
          await gate.promise
        }
        return buffered.take(sessionID, messageID)
      },
    }
    const a = instance(kv, A, recorder, { text, feed: buffered })
    await a.answer("s", "m1", "first")
    recorder.requests.length = 0
    hold = true
    await a.service.setOverride({ style: "tldr" })
    await flush()
    await a.service.handleEvent(at(A, textEnded("s", "m2", 0, "second")))
    await a.service.handleEvent(at(A, stepEnded("s", "m2")))
    gate.resolve()
    await flush()
    await flush()
    expect(recorder.requests.map((request) => request.text)).toEqual(["second"])
    expect(a.service.counters.rescheduleStale).toBe(1)
    expect(await a.service.getRewrite({ sessionID: "s" })).toMatchObject({ messageID: "m2" })
  })
})

describe("Service override propagation", () => {
  const A = "/work/a"
  const B = "/work/b"
  const at = (directory: string, event: { type: string; data?: unknown }) => ({ ...event, location: { directory } })

  /** A timer the test fires by hand. */
  function manualTimer() {
    const callbacks: Array<() => void> = []
    return {
      after: (callback: () => void, ms: number) => {
        expect(ms).toBe(OVERRIDE_POLL_MS)
        callbacks.push(callback)
        return () => {
          const index = callbacks.indexOf(callback)
          if (index >= 0) callbacks.splice(index, 1)
        }
      },
      fire: async () => {
        callbacks.shift()?.()
        await flush()
      },
      pending: () => callbacks.length,
    }
  }

  async function peer(kv: MemoryKv, location: string, provider: RewriteProvider, extra: Partial<ServiceDeps> = {}) {
    const buffered = new BufferedTextSource()
    const timer = manualTimer()
    const stateEvents: number[] = []
    const service = new Service({
      store: new Store(kv),
      text: buffered,
      feed: buffered,
      options: { minChars: 0 },
      location,
      provider: () => provider,
      publishRewrite: () => {},
      publishState: () => void stateEvents.push(1),
      now: () => 1000,
      after: timer.after,
      ...extra,
    })
    await service.init()
    const answer = async (sessionID: string, messageID: string, body: string) => {
      await service.handleEvent(at(location, textEnded(sessionID, messageID, 0, body)))
      await service.handleEvent(at(location, stepEnded(sessionID, messageID)))
      await flush()
    }
    return { service, answer, timer, stateEvents, buffered }
  }

  it("applies a style set through another location to the next step without a restart", async () => {
    const kv = new MemoryKv()
    const a = await peer(kv, A, new Recorder())
    const recorder = new Recorder()
    const b = await peer(kv, B, recorder)
    await a.service.setOverride({ style: "5y" })
    await b.answer("s", "m", "text")
    expect(recorder.requests[0]?.system).toContain("five-year-old")
    expect(b.service.getState().provenance.style).toBe("override")
  })

  it("keeps both instances' changes when they write different overrides", async () => {
    const kv = new MemoryKv()
    const a = await peer(kv, A, new Recorder())
    const b = await peer(kv, B, new Recorder())
    await a.service.setOverride({ style: "5y" })
    await b.service.setOverride({ language: "French" })
    expect(kv.data.get("overrides")).toEqual({ style: "5y", language: "French" })
    expect(b.service.getState().settings).toMatchObject({ style: "5y", language: "French" })
  })

  it("aborts a running job when another location disables claudish and this one polls", async () => {
    const kv = new MemoryKv()
    const gated = new Gated()
    const a = await peer(kv, A, new Recorder())
    const b = await peer(kv, B, gated)
    b.service.startPolling()
    await b.answer("s", "m", "text")
    expect(gated.calls).toHaveLength(1)
    await a.service.setOverride({ enabled: false })
    expect(gated.calls[0]?.request.signal.aborted).toBe(false)
    await b.timer.fire()
    expect(gated.calls[0]?.request.signal.aborted).toBe(true)
    expect(b.service.getState().settings.enabled).toBe(false)
    expect(b.timer.pending()).toBe(1)
  })

  it("publishes a state update once for an adopted change and nothing for an unchanged refresh", async () => {
    const kv = new MemoryKv()
    const a = await peer(kv, A, new Recorder())
    const b = await peer(kv, B, new Recorder())
    await a.service.setOverride({ model: "other" })
    await b.service.refreshOverrides()
    expect(b.stateEvents).toHaveLength(1)
    await b.service.refreshOverrides()
    await b.service.getFreshState()
    expect(b.stateEvents).toHaveLength(1)
    expect(b.service.counters.overridesAdopted).toBe(1)
  })

  it("reschedules owned sessions when an adopted change alters the rewrite", async () => {
    const kv = new MemoryKv()
    const a = await peer(kv, A, new Recorder())
    const recorder = new Recorder()
    const b = await peer(kv, B, recorder)
    await b.answer("s", "m", "text")
    await a.service.setOverride({ language: "French" })
    await b.service.refreshOverrides()
    await flush()
    expect(recorder.requests).toHaveLength(2)
    expect(recorder.requests[1]?.system).toContain("French")
  })

  it("admits with the cached overrides when the override read throws", async () => {
    const kv = new MemoryKv()
    const recorder = new Recorder()
    const b = await peer(kv, B, recorder)
    await b.service.setOverride({ style: "caveman" })
    const get = kv.get.bind(kv)
    kv.get = async (key) => {
      if (key === "overrides") throw new Error("storage hiccup")
      return get(key)
    }
    await b.answer("s", "m", "text")
    expect(recorder.requests).toHaveLength(1)
    expect(recorder.requests[0]?.system).toContain("caveman speak")
    expect(b.service.counters.overridesRefreshFailed).toBeGreaterThanOrEqual(1)
    expect(b.service.getState().settings.style).toBe("caveman")
    expect(b.stateEvents).toHaveLength(1)
  })

  it("does not let a slow old read overwrite a newer local write", async () => {
    const kv = new MemoryKv()
    const b = await peer(kv, B, new Recorder())
    const gate = deferred<void>()
    const get = kv.get.bind(kv)
    let slow = true
    kv.get = async (key) => {
      if (key === "overrides" && slow) {
        slow = false
        const value = await get(key)
        await gate.promise
        return value
      }
      return get(key)
    }
    const refreshing = b.service.refreshOverrides()
    await flush()
    const writing = b.service.setOverride({ style: "tldr" })
    await flush()
    gate.resolve()
    await Promise.all([refreshing, writing])
    expect(b.service.getState().settings.style).toBe("tldr")
    expect(kv.data.get("overrides")).toEqual({ style: "tldr" })
    await b.service.refreshOverrides()
    expect(b.service.getState().settings.style).toBe("tldr")
  })

  it("coalesces refreshes that wait behind the running operation", async () => {
    const kv = new MemoryKv()
    const b = await peer(kv, B, new Recorder())
    let reads = 0
    const gate = deferred<void>()
    const get = kv.get.bind(kv)
    kv.get = async (key) => {
      if (key === "overrides") {
        reads++
        if (reads === 1) await gate.promise
      }
      return get(key)
    }
    const first = b.service.refreshOverrides()
    await flush()
    const second = b.service.refreshOverrides()
    const third = b.service.refreshOverrides()
    expect(third).toBe(second)
    gate.resolve()
    await Promise.all([first, second, third])
    expect(reads).toBe(2)
  })

  it("applies a change locally when the write fails and persists it, with later remote changes, on recovery", async () => {
    const kv = new MemoryKv()
    const logs: string[] = []
    const a = await peer(kv, A, new Recorder(), { log: (message) => void logs.push(message) })
    const b = await peer(kv, B, new Recorder())
    kv.failWrites = true
    const state = await a.service.setOverride({ style: "5y" })
    expect(state.settings.style).toBe("5y")
    expect(a.service.counters.overridesPersistFailed).toBe(1)
    expect(kv.data.has("overrides")).toBe(false)
    expect(logs.filter((message) => message.includes("could not be saved"))).toHaveLength(1)

    kv.failWrites = false
    await b.service.setOverride({ language: "French" })
    await a.service.refreshOverrides()
    expect(kv.data.get("overrides")).toEqual({ style: "5y", language: "French" })
    expect(a.service.getState().settings).toMatchObject({ style: "5y", language: "French" })
    await b.service.refreshOverrides()
    expect(b.service.getState().settings.style).toBe("5y")
  })

  it("lets a later remote change through once an unpersisted local reset has been written", async () => {
    const kv = new MemoryKv()
    const a = await peer(kv, A, new Recorder())
    const b = await peer(kv, B, new Recorder())
    await a.service.setOverride({ style: "5y" })
    kv.failWrites = true
    await a.service.resetOverrides()
    expect(a.service.getState().settings.style).toBe("")
    kv.failWrites = false
    await a.service.refreshOverrides()
    expect(kv.data.has("overrides")).toBe(false)
    await b.service.setOverride({ style: "tldr" })
    await a.service.refreshOverrides()
    expect(a.service.getState().settings.style).toBe("tldr")
  })

  it("refreshes on another location's state event and ignores its own", async () => {
    const kv = new MemoryKv()
    const a = await peer(kv, A, new Recorder())
    const b = await peer(kv, B, new Recorder())
    await a.service.setOverride({ style: "caveman" })
    await b.service.handleEvent(at(B, { type: REMOTE_STATE_EVENT, data: {} }))
    expect(b.service.getState().settings.style).toBe("")
    expect(b.service.counters.stateEventsIgnored).toBe(1)
    await b.service.handleEvent(at(A, { type: REMOTE_STATE_EVENT, data: {} }))
    expect(b.service.getState().settings.style).toBe("caveman")
    expect(b.service.counters.overridesEventRefreshes).toBe(1)
  })

  it("cannot loop when each instance's state event triggers the other's refresh", async () => {
    const kv = new MemoryKv()
    let a!: Awaited<ReturnType<typeof peer>>
    let b!: Awaited<ReturnType<typeof peer>>
    a = await peer(kv, A, new Recorder(), { publishState: async () => void (await b.service.handleEvent(at(A, { type: REMOTE_STATE_EVENT, data: {} }))) })
    b = await peer(kv, B, new Recorder(), { publishState: async () => void (await a.service.handleEvent(at(B, { type: REMOTE_STATE_EVENT, data: {} }))) })
    await a.service.setOverride({ style: "tldr" })
    await flush()
    await flush()
    expect(b.service.getState().settings.style).toBe("tldr")
    expect(a.service.counters.overridesAdopted).toBe(0)
    expect(b.service.counters.overridesAdopted).toBe(1)
    expect(b.service.counters.overridesEventRefreshes).toBe(1)
    expect(a.service.counters.overridesEventRefreshes).toBe(1)
  })

  it("polls without overlapping, and stops when disposed", async () => {
    const kv = new MemoryKv()
    const b = await peer(kv, B, new Recorder())
    const gate = deferred<void>()
    const get = kv.get.bind(kv)
    let hold = true
    kv.get = async (key) => {
      if (key === "overrides" && hold) {
        hold = false
        await gate.promise
      }
      return get(key)
    }
    b.service.startPolling()
    b.service.startPolling()
    expect(b.timer.pending()).toBe(1)
    await b.timer.fire()
    expect(b.timer.pending()).toBe(0)
    gate.resolve()
    await flush()
    expect(b.timer.pending()).toBe(1)
    b.service.dispose()
    expect(b.timer.pending()).toBe(0)
  })

  it("does not re-read the overrides for text or cleanup events", async () => {
    const kv = new MemoryKv()
    const b = await peer(kv, B, new Recorder())
    let reads = 0
    const get = kv.get.bind(kv)
    kv.get = async (key) => {
      if (key === "overrides") reads++
      return get(key)
    }
    await b.service.handleEvent(at(B, textEnded("s", "m", 0, "text")))
    await b.service.handleEvent(at(B, { type: "session.execution.interrupted", data: { sessionID: "s" } }))
    await b.service.handleEvent(at(B, { type: "session.deleted", data: { sessionID: "s" } }))
    expect(reads).toBe(0)
  })
})

describe("Service failure classification", () => {
  function capture(provider: RewriteProvider, extra: Record<string, unknown> = {}) {
    const events: Array<{ status: RewriteStatus; detail: PublishDetail | undefined }> = []
    const harness = setup(provider, extra, {
      publishRewrite: (_sessionID, _messageID, status, detail) => void events.push({ status, detail }),
    })
    return { ...harness, events }
  }

  it("stores the kind of a failed record and publishes it with the reason, provider and model", async () => {
    const { answer, store, events } = capture(new StubProvider({ fail: "unreachable" }))
    await answer("s", "m", "text")
    await flush()
    expect(await store.getRewrite("s", "m")).toMatchObject({ status: "failed", kind: "unreachable" })
    expect(events.at(-1)).toEqual({
      status: "failed",
      detail: { kind: "unreachable", reason: "the rewrite provider could not be reached", provider: "stub", model: "stub" },
    })
  })

  it.each(["timeout", "unreachable", "model_missing", "provider_error", "empty", "truncated"] as const)("carries %s from the provider", async (kind) => {
    const recorder = new Recorder()
    recorder.failWith = new ProviderError(kind, "x")
    const { answer, store } = capture(recorder, { model: "gemma" })
    await answer("s", "m", "text")
    await flush()
    expect(await store.getRewrite("s", "m")).toMatchObject({ status: "failed", kind })
  })

  it("maps an unexpected exception to provider_error", async () => {
    const provider: RewriteProvider = {
      id: "broken",
      rewrite: async () => {
        throw new TypeError("boom")
      },
    }
    const { answer, store, events } = capture(provider)
    await answer("s", "m", "text")
    await flush()
    expect(await store.getRewrite("s", "m")).toMatchObject({ status: "failed", kind: "provider_error", reason: "unexpected error: boom" })
    expect(events.at(-1)?.detail?.kind).toBe("provider_error")
  })

  it("bounds the published reason and model", async () => {
    const recorder = new Recorder()
    recorder.failWith = new ProviderError("provider_error", "x", "r".repeat(1000))
    const { answer, events } = capture(recorder, { model: "m".repeat(400) })
    await answer("s", "m", "text")
    await flush()
    expect(events.at(-1)?.detail?.reason).toHaveLength(300)
    expect(events.at(-1)?.detail?.model).toHaveLength(128)
  })

  it("marks the skipped record for a missing model as no_model", async () => {
    const { answer, store, events } = capture(new Recorder(), { provider: "ollama" })
    await answer("s", "m", "text")
    expect(await store.getRewrite("s", "m")).toMatchObject({ status: "skipped", kind: "no_model" })
    expect(events.at(-1)).toEqual({ status: "skipped", detail: { kind: "no_model", reason: NO_MODEL_REASON, provider: "ollama", model: "" } })
  })

  it("reads a legacy failed record without a kind and drops an unknown kind", async () => {
    const { store, kv } = setup()
    kv.data.set("rewrite/s/old", { status: "failed", reason: "x", provider: "stub", model: "stub", at: 1 })
    kv.data.set("rewrite/s/future", { status: "failed", kind: "from-the-future", reason: "x", provider: "stub", model: "stub", at: 1 })
    expect(await store.getRewrite("s", "old")).toEqual({ status: "failed", reason: "x", provider: "stub", model: "stub", at: 1 })
    expect(await store.getRewrite("s", "future")).toEqual({ status: "failed", reason: "x", provider: "stub", model: "stub", at: 1 })
  })

  it("publishes no failure detail for a pending update", async () => {
    const { answer, events } = capture(new Gated())
    await answer("s", "m", "text")
    expect(events[0]).toEqual({ status: "pending", detail: undefined })
  })
})

describe("Service model requirement", () => {
  it.each([
    [{ provider: "codex" }, ""],
    [{ provider: "anthropic" }, "claude-haiku-5-5"],
    [{ provider: "openai" }, "gpt-5.6-luna"],
  ])("schedules %j with model %j", async (options, model) => {
    const provider = new Gated()
    const { service, answer } = setup(provider, options)
    await answer("s", "m", "text")
    await flush()
    expect(service.counters.scheduled).toBe(1)
    expect(service.counters.skippedNoModel).toBe(0)
    expect(provider.calls[0]?.request.model).toBe(model)
    service.dispose()
  })

  it("skips openai with a custom URL and no model", async () => {
    const provider = new Gated()
    const { service, answer } = setup(provider, { provider: "openai", openaiUrl: "http://localhost:1234/v1" })
    await answer("s", "m", "text")
    await flush()
    expect(await service.getRewrite({ sessionID: "s" })).toMatchObject({ status: "skipped", reason: NO_MODEL_REASON })
    expect(service.counters.skippedNoModel).toBe(1)
    expect(provider.calls).toHaveLength(0)
  })
})

describe("Service and API keys", () => {
  it("publishes and stores an upstream error that echoed the key only in redacted form", async () => {
    const secret = "sk-test-DO-NOT-LEAK-service"
    const events: unknown[] = []
    const provider = new AnthropicProvider({
      baseUrl: "https://anthropic.test",
      apiKey: secret,
      maxTokens: 1,
      timeoutMs: 1000,
      fetch: (async () => new Response(JSON.stringify({ error: { message: `bad key ${secret}` } }), { status: 401 })) as typeof fetch,
    })
    const { service, answer, kv } = setup(provider, { provider: "anthropic" }, {
      publishRewrite: (_session, _message, status, detail) => void events.push({ status, detail }),
    })
    await answer("s", "m", "text")
    await vi.waitFor(() => expect(events).toHaveLength(2))
    const seen = JSON.stringify([events, [...kv.data], service.getState(), await service.getRewrite({ sessionID: "s" })])
    expect(seen).toContain("bad key [redacted]")
    expect(seen).not.toContain(secret)
  })
})
