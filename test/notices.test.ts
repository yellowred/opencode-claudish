import { describe, expect, it } from "vitest"
import { createNoticeState, decideNotice, NOTICE_FLOOR_MS, type NoticeInput } from "../src/core/notices.js"
import type { RewriteEvent } from "../src/protocol.js"

const failed = (overrides: Partial<RewriteEvent> = {}): RewriteEvent => ({
  sessionID: "s1",
  messageID: "m1",
  status: "failed",
  kind: "unreachable",
  reason: "the rewrite provider could not be reached",
  provider: "ollama",
  model: "gemma",
  ...overrides,
})

const rewrite = (event: RewriteEvent, extra: Partial<Extract<NoticeInput, { type: "rewrite" }>> = {}): NoticeInput => ({
  type: "rewrite",
  event,
  now: 0,
  enabled: true,
  panelOpen: false,
  eventDirectory: undefined,
  location: undefined,
  ...extra,
})

describe("decideNotice", () => {
  it("toasts the first failure with provider, model and an actionable reason", () => {
    const state = createNoticeState()
    const decision = decideNotice(state, rewrite(failed()))
    expect(decision.outcome).toBe("shown")
    expect(decision.toast).toEqual({
      title: "claudish",
      variant: "error",
      message: "Rewrites are failing (ollama · gemma): the rewrite provider could not be reached. Not repeated until a rewrite succeeds.",
    })
    expect(state.counters.shown).toBe(1)
  })

  it("suppresses the same key until a rewrite succeeds", () => {
    const state = createNoticeState()
    decideNotice(state, rewrite(failed()))
    for (const sessionID of ["s1", "s2", "s3", "s2"]) {
      expect(decideNotice(state, rewrite(failed({ sessionID }))).outcome).toBe("suppressedSame")
    }
    expect(state.counters).toMatchObject({ shown: 1, suppressedSame: 4 })
  })

  it("lets a different provider, model or kind through", () => {
    const state = createNoticeState()
    expect(decideNotice(state, rewrite(failed({ kind: "model_missing", model: "a" }))).outcome).toBe("shown")
    expect(decideNotice(state, rewrite(failed({ kind: "model_missing", model: "b" }))).outcome).toBe("shown")
    expect(decideNotice(state, rewrite(failed({ kind: "timeout", model: "b" }))).outcome).toBe("shown")
    expect(decideNotice(state, rewrite(failed({ kind: "timeout", model: "b", provider: "other" }))).outcome).toBe("shown")
  })

  it("applies a ten-minute floor per key after the key was cleared by a success", () => {
    const state = createNoticeState()
    expect(decideNotice(state, rewrite(failed(), { now: 0 })).outcome).toBe("shown")
    expect(decideNotice(state, rewrite({ ...failed(), status: "ready" }, { now: 1000 })).outcome).toBe("cleared")
    expect(decideNotice(state, rewrite(failed(), { now: 60_000 })).outcome).toBe("suppressedRecent")
    expect(decideNotice(state, rewrite({ ...failed(), status: "ready" }, { now: 61_000 })).outcome).toBe("cleared")
    expect(decideNotice(state, rewrite(failed(), { now: NOTICE_FLOOR_MS - 1 })).outcome).toBe("suppressedRecent")
    expect(decideNotice(state, rewrite({ ...failed(), status: "ready" }, { now: NOTICE_FLOOR_MS })).outcome).toBe("cleared")
    expect(decideNotice(state, rewrite(failed(), { now: NOTICE_FLOOR_MS })).outcome).toBe("shown")
    expect(state.counters).toMatchObject({ shown: 2, suppressedRecent: 2 })
  })

  it("records the key but stays silent while the panel is open", () => {
    const state = createNoticeState()
    expect(decideNotice(state, rewrite(failed(), { panelOpen: true })).outcome).toBe("suppressedPanelOpen")
    expect(state.announcedKey).toBe("ollama|gemma|unreachable")
    expect(decideNotice(state, rewrite(failed())).outcome).toBe("suppressedSame")
  })

  it("suppresses while disabled without recording the key, and resets when turned back on", () => {
    const state = createNoticeState()
    decideNotice(state, { type: "state", enabled: true })
    decideNotice(state, { type: "state", enabled: false })
    expect(decideNotice(state, rewrite(failed(), { enabled: false })).outcome).toBe("suppressedDisabled")
    expect(state.announcedKey).toBeUndefined()
    expect(decideNotice(state, { type: "state", enabled: true }).outcome).toBe("reset")
    expect(decideNotice(state, rewrite(failed())).outcome).toBe("shown")
  })

  it("clears every timestamp when turned back on", () => {
    const state = createNoticeState()
    decideNotice(state, { type: "state", enabled: false })
    decideNotice(state, rewrite(failed(), { now: 0 }))
    decideNotice(state, { type: "state", enabled: true })
    decideNotice(state, rewrite(failed(), { now: 1000 }))
    decideNotice(state, rewrite({ ...failed(), status: "ready" }, { now: 2000 }))
    expect(decideNotice(state, { type: "state", enabled: false }).outcome).toBe("ignored")
    expect(decideNotice(state, { type: "state", enabled: true }).outcome).toBe("reset")
    expect(state.shownAt.size).toBe(0)
  })

  it("ignores events of another location and changes nothing", () => {
    const state = createNoticeState()
    const decision = decideNotice(state, rewrite(failed(), { eventDirectory: "/work/b", location: "/work/a" }))
    expect(decision.outcome).toBe("ignoredOtherLocation")
    expect(state.announcedKey).toBeUndefined()
    expect(state.counters.ignoredOtherLocation).toBe(1)
    expect(decideNotice(state, rewrite(failed(), { eventDirectory: "/work/a", location: "/work/a" })).outcome).toBe("shown")
    expect(decideNotice(createNoticeState(), rewrite(failed(), { eventDirectory: "/work/b" })).outcome).toBe("shown")
  })

  it("warns about a missing model with the command to fix it", () => {
    const decision = decideNotice(createNoticeState(), rewrite({ sessionID: "s", messageID: "m", status: "skipped", kind: "no_model", provider: "ollama", model: "" }))
    expect(decision.toast).toEqual({
      title: "claudish",
      variant: "warning",
      message: "Claudish rewrites are paused: no model is set. Use /claudish model <name>.",
    })
  })

  it("ignores skipped events of other kinds, pending and none", () => {
    const state = createNoticeState()
    for (const status of ["skipped", "pending", "none"] as const) {
      expect(decideNotice(state, rewrite({ sessionID: "s", messageID: "m", status })).outcome).toBe("ignored")
    }
    expect(state.counters.shown).toBe(0)
  })

  it("keeps URLs and HTTP details out of the toast", () => {
    const reasons = ["cannot reach ollama at http://localhost:11434; start it", "ollama returned an error: HTTP 500", "x".repeat(400)]
    for (const reason of reasons) {
      const message = decideNotice(createNoticeState(), rewrite(failed({ kind: "provider_error", reason }))).toast?.message ?? ""
      expect(message).toBe("Rewrites are failing (ollama · gemma): the provider returned an error. Not repeated until a rewrite succeeds.")
    }
  })

  it("keeps a short actionable reason", () => {
    const reason = "the model gemma is not pulled; run: ollama pull gemma."
    const message = decideNotice(createNoticeState(), rewrite(failed({ kind: "model_missing", reason }))).toast?.message
    expect(message).toBe("Rewrites are failing (ollama · gemma): the model gemma is not pulled; run: ollama pull gemma. Not repeated until a rewrite succeeds.")
  })

  it("handles an event without provider, model or kind", () => {
    const decision = decideNotice(createNoticeState(), rewrite({ sessionID: "s", messageID: "m", status: "failed" }))
    expect(decision.toast?.message).toBe("Rewrites are failing: the provider returned an error. Not repeated until a rewrite succeeds.")
  })
})
