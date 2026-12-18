import { describe, expect, it } from "vitest"
import { AnthropicProvider, type AnthropicOptions } from "../src/server/anthropic.js"
import { failure, json, request, SECRET, waiting, type Respond } from "./provider-helpers.js"

function provider(respond: Respond, extra: Partial<AnthropicOptions> = {}) {
  return new AnthropicProvider({
    baseUrl: "https://anthropic.test",
    apiKey: SECRET,
    maxTokens: 4096,
    timeoutMs: 5000,
    fetch: ((url: string, init: RequestInit) => respond(String(url), init)) as typeof fetch,
    ...extra,
  })
}

const ok = (text = "out") => ({ content: [{ type: "text", text }], stop_reason: "end_turn" })

describe("AnthropicProvider request", () => {
  it("posts to /v1/messages with exactly the documented headers and body", async () => {
    let seen: { url: string; init: RequestInit } | undefined
    const result = await provider(
      (url, init) => {
        seen = { url, init }
        return json(ok())
      },
      { maxTokens: 123 },
    ).rewrite(request("the text"))
    expect(result).toEqual({ text: "out" })
    expect(seen?.url).toBe("https://anthropic.test/v1/messages")
    expect(seen?.init.method).toBe("POST")
    expect(seen?.init.redirect).toBe("manual")
    expect(seen?.init.headers).toEqual({ "x-api-key": SECRET, "anthropic-version": "2023-06-01", "Content-Type": "application/json" })
    // toEqual on the whole body: no temperature or other sampling parameter.
    expect(JSON.parse(String(seen?.init.body))).toEqual({
      model: "m1",
      max_tokens: 123,
      system: "sys",
      messages: [{ role: "user", content: "the text" }],
    })
  })

  it("concatenates the text blocks in order and skips other blocks", async () => {
    const body = {
      content: [{ type: "thinking", thinking: "no" }, { type: "text", text: "a" }, { type: "tool_use" }, { type: "text", text: "b" }],
    }
    expect((await provider(() => json(body)).rewrite(request())).text).toBe("ab")
  })

  it.each([undefined, ""])("sends nothing without a key (%j)", async (apiKey) => {
    let calls = 0
    const error = await failure(provider(() => (calls++, json(ok())), { apiKey }).rewrite(request()))
    expect(calls).toBe(0)
    expect(error.kind).toBe("provider_error")
    expect(error.userMessage).toBe(
      "no Anthropic API key in the opencode server's environment; set CLAUDISH_ANTHROPIC_KEY or ANTHROPIC_API_KEY",
    )
  })

  it("sends nothing for a key a header error could echo", async () => {
    let calls = 0
    const error = await failure(provider(() => (calls++, json(ok())), { apiKey: `${SECRET}\n` }).rewrite(request()))
    expect(calls).toBe(0)
    expect(error.kind).toBe("provider_error")
    expect(`${error.message} ${error.userMessage}`).not.toContain(SECRET)
  })
})

describe("AnthropicProvider failures", () => {
  it("maps a rejected fetch to unreachable, redacting the key", async () => {
    const error = await failure(provider(() => Promise.reject(new TypeError(`bad header ${SECRET}`))).rewrite(request()))
    expect(error.kind).toBe("unreachable")
    expect(error.userMessage).toBe("cannot reach https://anthropic.test")
    expect(error.message).toContain("[redacted]")
    expect(error.message).not.toContain(SECRET)
  })

  it("maps the timeout to timeout", async () => {
    const error = await failure(provider(waiting, { timeoutMs: 20 }).rewrite(request()))
    expect(error.kind).toBe("timeout")
    expect(error.userMessage).toContain("raise the timeoutMs option")
  })

  it("rethrows the caller's abort reason", async () => {
    const controller = new AbortController()
    const pending = provider(waiting).rewrite(request("x", controller.signal))
    controller.abort(new Error("superseded"))
    await expect(pending).rejects.toThrow("superseded")
  })

  it("lets the caller's abort win over a fetch failure", async () => {
    const controller = new AbortController()
    controller.abort(new Error("already cancelled"))
    await expect(
      provider(() => Promise.reject(new Error("x")), { timeoutMs: 1 }).rewrite(request("x", controller.signal)),
    ).rejects.toThrow("already cancelled")
  })

  it("maps 404 not_found_error to model_missing with its own wording", async () => {
    const body = { type: "error", error: { type: "not_found_error", message: "model: m1" } }
    const error = await failure(provider(() => json(body, 404)).rewrite(request()))
    expect(error.kind).toBe("model_missing")
    expect(error.userMessage).toBe("Anthropic has no model named m1; set another with /claudish model <name>")
  })

  it.each([200, 401, 404, 500])("reports the body's error message at HTTP %i, redacted", async (status) => {
    const body = { error: { type: "authentication_error", message: `invalid key ${SECRET}` } }
    const error = await failure(provider(() => json(body, status)).rewrite(request()))
    expect(error.kind).toBe("provider_error")
    expect(error.userMessage).toBe("Anthropic API error: invalid key [redacted]")
    expect(error.message).not.toContain(SECRET)
  })

  it.each([429, 500, 503])("describes HTTP %i without a message as an endpoint problem", async (status) => {
    const error = await failure(provider(() => json("<html>bad gateway</html>", status)).rewrite(request()))
    expect(error.kind).toBe("provider_error")
    expect(error.userMessage).toBe(`HTTP ${status} from the endpoint; it may be down, overloaded, or rate-limiting`)
  })

  it.each([302, 400, 404])("points at anthropicUrl for HTTP %i without a message", async (status) => {
    const error = await failure(provider(() => json("<html>not an api</html>", status)).rewrite(request()))
    expect(error.kind).toBe("provider_error")
    expect(error.userMessage).toBe(
      `HTTP ${status} with no error message in the response; check that the anthropicUrl option is an Anthropic-compatible API base URL`,
    )
  })

  it.each(["{not json", "[1]"])("maps a 2xx body of %s to provider_error", async (body) => {
    const error = await failure(provider(() => json(body)).rewrite(request()))
    expect(error.kind).toBe("provider_error")
    expect(error.userMessage).toBe("Anthropic returned a response that is not valid JSON")
  })

  it("discards output that hit max_tokens", async () => {
    const body = { ...ok("half a sen"), stop_reason: "max_tokens" }
    const error = await failure(provider(() => json(body), { maxTokens: 7 }).rewrite(request()))
    expect(error.kind).toBe("truncated")
    expect(error.userMessage).toContain("anthropicMaxTokens output cap (7 tokens)")
  })

  it.each([{ content: [] }, {}, { content: [{ type: "thinking" }] }, { content: [{ type: "text", text: "" }] }])(
    "maps %j to empty",
    async (body) => {
      const error = await failure(provider(() => json(body)).rewrite(request()))
      expect(error.kind).toBe("empty")
      expect(error.userMessage).toBeUndefined()
    },
  )
})
