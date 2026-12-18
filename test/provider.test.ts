import { describe, expect, it } from "vitest"
import { ProviderError, STUB_PREFIX, StubProvider } from "../src/server/provider.js"

const request = (text: string, signal = new AbortController().signal) => ({ text, system: "system", model: "stub", signal })

describe("StubProvider", () => {
  it("is deterministic and derived from the input", async () => {
    const provider = new StubProvider({ words: 3 })
    const first = await provider.rewrite(request("one two three four five"))
    const second = await provider.rewrite(request("one two three four five"))
    expect(first).toEqual(second)
    expect(first.text).toBe(`${STUB_PREFIX} one two three …`)
  })

  it("does not add an ellipsis when nothing was cut", async () => {
    const result = await new StubProvider({ words: 10 }).rewrite(request("  short   text "))
    expect(result.text).toBe(`${STUB_PREFIX} short text`)
  })

  it.each(["timeout", "unreachable", "model_missing", "provider_error", "truncated"] as const)("injects a %s failure", async (fail) => {
    await expect(new StubProvider({ fail }).rewrite(request("x"))).rejects.toMatchObject({
      name: "ProviderError",
      kind: fail,
    })
    await expect(new StubProvider({ fail }).rewrite(request("x"))).rejects.toBeInstanceOf(ProviderError)
  })

  it("injects an empty result", async () => {
    expect((await new StubProvider({ fail: "empty" }).rewrite(request("x"))).text).toBe("")
  })

  it("stops waiting when aborted during the injected delay", async () => {
    const controller = new AbortController()
    const pending = new StubProvider({ delayMs: 10_000 }).rewrite(request("x", controller.signal))
    controller.abort(new Error("cancelled"))
    await expect(pending).rejects.toThrow("cancelled")
  })

  it("honours the delay", async () => {
    const started = Date.now()
    await new StubProvider({ delayMs: 30 }).rewrite(request("x"))
    expect(Date.now() - started).toBeGreaterThanOrEqual(25)
  })
})
