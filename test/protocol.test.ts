import { describe, expect, it } from "vitest"
import { parseGetRewriteInput, parseOverridePatch, parseRewriteView, parseStateView } from "../src/protocol.js"
import { Claudish } from "../src/rpc.js"
import { resolveSettings } from "../src/server/settings.js"

describe("parseGetRewriteInput", () => {
  it("accepts a session with optional message and retry", () => {
    expect(parseGetRewriteInput({ sessionID: "s" })).toEqual({ ok: true, value: { sessionID: "s", retry: false } })
    expect(parseGetRewriteInput({ sessionID: "s", messageID: "m", retry: true })).toEqual({
      ok: true,
      value: { sessionID: "s", messageID: "m", retry: true },
    })
  })

  it.each([
    [null, "input"],
    [[], "input"],
    [{}, "sessionID"],
    [{ sessionID: "" }, "sessionID"],
    [{ sessionID: 3 }, "sessionID"],
    [{ sessionID: "s", messageID: "" }, "messageID"],
    [{ sessionID: "s", messageID: 4 }, "messageID"],
    [{ sessionID: "s", retry: "yes" }, "retry"],
  ])("rejects %j", (input, field) => {
    expect(parseGetRewriteInput(input)).toMatchObject({ ok: false, field })
  })
})

describe("parseOverridePatch", () => {
  it("accepts an empty or enabled-only patch", () => {
    expect(parseOverridePatch({ patch: {} })).toEqual({ ok: true, value: {} })
    expect(parseOverridePatch({ patch: { enabled: false } })).toEqual({ ok: true, value: { enabled: false } })
  })

  it.each([
    [{}, "patch"],
    [{ patch: null }, "patch"],
    [{ patch: { enabled: 1 } }, "patch.enabled"],
    [{ patch: { model: "x" } }, "patch.model"],
  ])("rejects %j", (input, field) => {
    expect(parseOverridePatch(input)).toMatchObject({ ok: false, field })
  })
})

describe("response parsers", () => {
  it("narrows a rewrite view and tolerates garbage", () => {
    expect(parseRewriteView({ status: "ready", messageID: "m", text: "t", label: "stub", extra: 1 })).toEqual({
      status: "ready",
      messageID: "m",
      text: "t",
      label: "stub",
    })
    expect(parseRewriteView({ status: "pending", startedAt: 5 })).toEqual({ status: "pending", startedAt: 5 })
    expect(parseRewriteView(42).status).toBe("failed")
    expect(parseRewriteView({ status: "weird" }).status).toBe("failed")
  })

  it("narrows a state view", () => {
    const state = resolveSettings({}, {})
    expect(parseStateView(state)).toEqual(state)
    expect(parseStateView({ settings: {}, provenance: {} })).toBeUndefined()
    expect(parseStateView(undefined)).toBeUndefined()
  })
})

describe("resolveSettings", () => {
  it("applies override over option over default, with provenance", () => {
    expect(resolveSettings({}, {})).toEqual({
      settings: { enabled: true, provider: "stub", model: "stub" },
      provenance: { enabled: "default", provider: "default", model: "default" },
    })
    expect(resolveSettings({}, { enabled: false, model: "m1" })).toEqual({
      settings: { enabled: false, provider: "stub", model: "m1" },
      provenance: { enabled: "option", provider: "default", model: "option" },
    })
    expect(resolveSettings({ enabled: true }, { enabled: false }).provenance.enabled).toBe("override")
  })

  it("ignores options of the wrong type", () => {
    expect(resolveSettings({}, { enabled: "no", provider: 3 }).provenance).toEqual({
      enabled: "default",
      provider: "default",
      model: "default",
    })
  })
})

describe("Claudish RPC contract", () => {
  it("declares the agreed methods and events", () => {
    expect(Claudish.id).toBe("claudish")
    expect(Object.keys(Claudish.methods).sort()).toEqual(["getRewrite", "getState", "resetOverrides", "setOverride"])
    expect(Object.keys(Claudish.events).sort()).toEqual(["rewriteUpdated", "stateUpdated"])
  })

  it("keeps rewrite text out of the update event", () => {
    const properties = Object.keys((Claudish.events.rewriteUpdated.schema as { properties: object }).properties)
    expect(properties).toEqual(["sessionID", "messageID", "status"])
  })
})
