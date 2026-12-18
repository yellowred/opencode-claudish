import { describe, expect, it } from "vitest"
import { parseGetRewriteInput, parseOverridePatch, parseRewriteEvent, parseRewriteView, parseStateView } from "../src/protocol.js"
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
    [{ patch: { provider: "ollama" } }, "patch.provider"],
    [{ patch: { style: "formal" } }, "patch.style"],
    [{ patch: { language: 3 } }, "patch.language"],
    [{ patch: { model: "has space" } }, "patch.model"],
    [{ patch: { model: 7 } }, "patch.model"],
  ])("rejects %j", (input, field) => {
    expect(parseOverridePatch(input)).toMatchObject({ ok: false, field })
  })
})

describe("parseOverridePatch for the rewrite settings", () => {
  it("accepts style, language and model, with empty strings as clears", () => {
    expect(parseOverridePatch({ patch: { style: "5y", language: "Esperanto", model: "llama3.2:3b" } })).toEqual({
      ok: true,
      value: { style: "5y", language: "Esperanto", model: "llama3.2:3b" },
    })
    expect(parseOverridePatch({ patch: { style: "", language: "", model: "" } })).toEqual({
      ok: true,
      value: { style: "", language: "", model: "" },
    })
  })

  it("normalizes the language to a short plain name", () => {
    expect(parseOverridePatch({ patch: { language: "  Brazilian \n Portuguese  and more words " } })).toEqual({
      ok: true,
      value: { language: "Brazilian Portuguese and" },
    })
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
  const allDefault = {
    enabled: "default",
    provider: "default",
    model: "default",
    ollamaUrl: "default",
    style: "default",
    language: "default",
    minChars: "default",
    promptFile: "default",
    timeoutMs: "default",
  }

  it("has the documented defaults", () => {
    expect(resolveSettings({}, {})).toEqual({
      settings: {
        enabled: true,
        provider: "stub",
        model: "stub",
        ollamaUrl: "http://localhost:11434",
        style: "",
        language: "",
        minChars: 200,
        promptFile: "",
        timeoutMs: 45000,
      },
      provenance: allDefault,
    })
  })

  it("applies override over option over default, with provenance", () => {
    const resolved = resolveSettings({ style: "tldr", model: "big" }, { enabled: false, model: "m1", style: "5y", language: "Esperanto", minChars: 50 })
    expect(resolved.settings).toMatchObject({ enabled: false, model: "big", style: "tldr", language: "Esperanto", minChars: 50 })
    expect(resolved.provenance).toMatchObject({
      enabled: "option",
      model: "override",
      style: "override",
      language: "option",
      minChars: "option",
      provider: "default",
    })
    expect(resolveSettings({ enabled: true }, { enabled: false }).provenance.enabled).toBe("override")
  })

  it("ignores options of the wrong type or outside their range", () => {
    expect(
      resolveSettings(
        {},
        { enabled: "no", provider: 3, style: "formal", minChars: -1, timeoutMs: 0, ollamaUrl: "", model: "", language: 4 },
      ).provenance,
    ).toEqual(allDefault)
    expect(resolveSettings({}, { provider: "openai" }).settings.provider).toBe("stub")
  })

  it("has no shipped model for ollama", () => {
    const unset = resolveSettings({}, { provider: "ollama" })
    expect(unset.settings.model).toBe("")
    expect(unset.provenance.model).toBe("default")
    expect(resolveSettings({ model: "gemma" }, { provider: "ollama" }).settings.model).toBe("gemma")
    expect(resolveSettings({}, { provider: "ollama", model: "qwen" }).settings.model).toBe("qwen")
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
    expect(properties).toEqual(["sessionID", "messageID", "status", "kind", "reason", "provider", "model"])
    expect(Claudish.events.rewriteUpdated.schema.required).toEqual(["sessionID", "messageID", "status"])
  })

  it("parses a rewrite event with or without the failure fields and bounds long strings", () => {
    expect(parseRewriteEvent({ sessionID: "s", messageID: "m", status: "ready" })).toEqual({ sessionID: "s", messageID: "m", status: "ready" })
    expect(
      parseRewriteEvent({ sessionID: "s", messageID: "m", status: "failed", kind: "unreachable", reason: "r", provider: "ollama", model: "gemma" }),
    ).toEqual({ sessionID: "s", messageID: "m", status: "failed", kind: "unreachable", reason: "r", provider: "ollama", model: "gemma" })
    expect(parseRewriteEvent({ sessionID: "s", messageID: "m", status: "skipped", kind: "no_model" })?.kind).toBe("no_model")
    expect(parseRewriteEvent({ sessionID: "s", messageID: "m", status: "failed", kind: "from-the-future" })).toEqual({ sessionID: "s", messageID: "m", status: "failed" })
    const long = parseRewriteEvent({ sessionID: "s", messageID: "m", status: "failed", reason: "x".repeat(5000), model: "y".repeat(5000) })
    expect(long?.reason).toHaveLength(300)
    expect(long?.model).toHaveLength(128)
    expect(parseRewriteEvent({ sessionID: "s", status: "ready" })).toBeUndefined()
    expect(parseRewriteEvent({ sessionID: "s", messageID: "m", status: "weird" })).toBeUndefined()
    expect(parseRewriteEvent(null)).toBeUndefined()
  })
})
