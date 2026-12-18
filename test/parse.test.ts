import { describe, expect, it } from "vitest"
import { resolveSettings } from "../src/server/settings.js"
import { describeSetting, parseCommand, USAGE } from "../src/tui/parse.js"

describe("parseCommand", () => {
  it("keeps the existing subcommands", () => {
    expect(parseCommand(undefined)).toEqual({ kind: "panel" })
    expect(parseCommand("  panel ")).toEqual({ kind: "panel" })
    expect(parseCommand("on")).toEqual({ kind: "enabled", enabled: true })
    expect(parseCommand("off")).toEqual({ kind: "enabled", enabled: false })
    expect(parseCommand("reset")).toEqual({ kind: "reset" })
    expect(parseCommand("retry")).toEqual({ kind: "retry" })
    expect(parseCommand("bogus")).toEqual({ kind: "invalid", message: USAGE })
  })

  it("parses style, with a bare form that clears it", () => {
    expect(parseCommand("style tldr")).toEqual({ kind: "override", key: "style", patch: { style: "tldr" } })
    expect(parseCommand("style 5y")).toEqual({ kind: "override", key: "style", patch: { style: "5y" } })
    expect(parseCommand("style")).toEqual({ kind: "override", key: "style", patch: { style: "" } })
    expect(parseCommand("style formal")).toMatchObject({ kind: "invalid" })
  })

  it("parses a multi-word language and a bare clear", () => {
    expect(parseCommand("language Brazilian Portuguese")).toEqual({
      kind: "override",
      key: "language",
      patch: { language: "Brazilian Portuguese" },
    })
    expect(parseCommand("language")).toEqual({ kind: "override", key: "language", patch: { language: "" } })
  })

  it("parses a model name and rejects spaces", () => {
    expect(parseCommand("model llama3.2:3b")).toEqual({ kind: "override", key: "model", patch: { model: "llama3.2:3b" } })
    expect(parseCommand("model")).toEqual({ kind: "override", key: "model", patch: { model: "" } })
    expect(parseCommand("model two words")).toMatchObject({ kind: "invalid" })
  })
})

describe("describeSetting", () => {
  it("names the effective value and where it came from", () => {
    expect(describeSetting(resolveSettings({ style: "tldr" }, {}), "style")).toBe("Style is tldr (set by /claudish).")
    expect(describeSetting(resolveSettings({}, { language: "Esperanto" }), "language")).toBe(
      "Language is Esperanto (from the plugin options).",
    )
    expect(describeSetting(resolveSettings({}, {}), "style")).toBe("Style is plain rewrite (the default).")
    expect(describeSetting(resolveSettings({}, { provider: "ollama" }), "model")).toBe("Model is not set (the default).")
  })
})
