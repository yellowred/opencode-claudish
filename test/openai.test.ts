import { describe, expect, it } from "vitest"
import { OpenAIProvider, type OpenAIOptions } from "../src/server/openai.js"
import { createProvider } from "../src/server/providers.js"
import { resolveSettings } from "../src/server/settings.js"
import { failure, json, request, SECRET, waiting, type Respond } from "./provider-helpers.js"

function provider(respond: Respond, extra: Partial<OpenAIOptions> = {}) {
  return new OpenAIProvider({
    baseUrl: "https://openai.test/v1",
    apiKey: SECRET,
    keyRequired: true,
    effort: "",
    timeoutMs: 5000,
    fetch: ((url: string, init: RequestInit) => respond(String(url), init)) as typeof fetch,
    ...extra,
  })
}

const ok = (content = "out", finish = "stop") => ({ choices: [{ message: { content }, finish_reason: finish }] })

async function capture(extra: Partial<OpenAIOptions> = {}) {
  let seen: { url: string; init: RequestInit } | undefined
  await provider((url, init) => {
    seen = { url, init }
    return json(ok())
  }, extra).rewrite(request("the text"))
  return { url: seen!.url, init: seen!.init, body: JSON.parse(String(seen!.init.body)) as Record<string, unknown> }
}

describe("OpenAIProvider request", () => {
  it("posts to /chat/completions with exactly the documented headers and body", async () => {
    const { url, init, body } = await capture()
    expect(url).toBe("https://openai.test/v1/chat/completions")
    expect(init.method).toBe("POST")
    expect(init.redirect).toBe("manual")
    expect(init.headers).toEqual({ "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` })
    // toEqual on the whole body: no temperature, max_tokens or max_completion_tokens.
    expect(body).toEqual({
      model: "m1",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "the text" },
      ],
    })
  })

  it("sends no Authorization header to a keyless custom URL", async () => {
    const { init } = await capture({ apiKey: undefined, keyRequired: false })
    expect(init.headers).toEqual({ "Content-Type": "application/json" })
  })

  it.each([
    ["unset, default URL", {}, "none"],
    ["unset, custom URL", { openaiUrl: "http://localhost:1234/v1" }, undefined],
    ["set empty, default URL", { openaiEffort: "" }, undefined],
    ["set, default URL", { openaiEffort: "low" }, "low"],
    ["set, custom URL", { openaiUrl: "http://localhost:1234/v1", openaiEffort: "high" }, "high"],
    ["unset, default URL with trailing slashes", { openaiUrl: "https://api.openai.com/v1//" }, "none"],
  ])("reasoning_effort: %s", async (_name, options, expected) => {
    const { settings } = resolveSettings({}, { provider: "openai", model: "m1", ...options })
    const original = globalThis.fetch
    let body: Record<string, unknown> = {}
    globalThis.fetch = ((_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body))
      return json(ok())
    }) as typeof fetch
    try {
      await createProvider("openai", settings, { CLAUDISH_OPENAI_KEY: SECRET })!.rewrite(request())
    } finally {
      globalThis.fetch = original
    }
    expect(body["reasoning_effort"]).toBe(expected)
    expect("reasoning_effort" in body).toBe(expected !== undefined)
  })

  it("sends nothing without a key when one is required", async () => {
    let calls = 0
    const error = await failure(provider(() => (calls++, json(ok())), { apiKey: undefined }).rewrite(request()))
    expect(calls).toBe(0)
    expect(error.kind).toBe("provider_error")
    expect(error.userMessage).toBe("no OpenAI API key in the opencode server's environment; set CLAUDISH_OPENAI_KEY or OPENAI_API_KEY")
  })

  it("sends nothing for a key a header error could echo", async () => {
    let calls = 0
    const error = await failure(provider(() => (calls++, json(ok())), { apiKey: `${SECRET}\u00e9` }).rewrite(request()))
    expect(calls).toBe(0)
    expect(`${error.message} ${error.userMessage}`).not.toContain(SECRET)
  })
})

describe("OpenAIProvider failures", () => {
  it("maps a rejected fetch to unreachable, redacting the key", async () => {
    const error = await failure(provider(() => Promise.reject(new TypeError(`bad header ${SECRET}`))).rewrite(request()))
    expect(error.kind).toBe("unreachable")
    expect(error.userMessage).toBe("cannot reach https://openai.test/v1")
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

  it("maps model_not_found to model_missing with its own wording", async () => {
    const body = { error: { code: "model_not_found", message: "no such model" } }
    const error = await failure(provider(() => json(body, 404)).rewrite(request()))
    expect(error.kind).toBe("model_missing")
    expect(error.userMessage).toBe("OpenAI has no model named m1; set another with /claudish model <name>")
  })

  it("never reports an HTML 404 page as a missing model", async () => {
    const error = await failure(provider(() => json("<html>model_not_found</html>", 404)).rewrite(request()))
    expect(error.kind).toBe("provider_error")
    expect(error.userMessage).toBe(
      "HTTP 404 with no error message in the response; check that the openaiUrl option is an OpenAI-compatible API base URL, usually ending in /v1",
    )
  })

  it.each([
    [{ error: { message: `bad ${SECRET}` } }, 401],
    [{ error: `bad ${SECRET}` }, 200],
    [{ error: `bad ${SECRET}` }, 500],
  ])("reports %j (HTTP %i), redacted", async (body, status) => {
    const error = await failure(provider(() => json(body, status)).rewrite(request()))
    expect(error.kind).toBe("provider_error")
    expect(error.userMessage).toBe("OpenAI API error: bad [redacted]")
    expect(error.message).not.toContain(SECRET)
  })

  it.each([429, 502])("describes HTTP %i without a message as an endpoint problem", async (status) => {
    const error = await failure(provider(() => json("bad gateway", status)).rewrite(request()))
    expect(error.userMessage).toBe(`HTTP ${status} from the endpoint; it may be down, overloaded, or rate-limiting`)
  })

  it("maps a 2xx non-JSON body to provider_error", async () => {
    const error = await failure(provider(() => json("<html/>")).rewrite(request()))
    expect(error.userMessage).toBe("OpenAI returned a response that is not valid JSON")
  })

  it("discards output that hit the token limit", async () => {
    const error = await failure(provider(() => json(ok("half a sen", "length"))).rewrite(request()))
    expect(error.kind).toBe("truncated")
    expect(error.userMessage).toContain("output-token limit")
  })

  it.each([{ choices: [] }, {}, ok(""), { choices: [{ message: { content: null } }] }])("maps %j to empty", async (body) => {
    const error = await failure(provider(() => json(body)).rewrite(request()))
    expect(error.kind).toBe("empty")
    expect(error.userMessage).toBeUndefined()
  })

  it("accepts a success body that carries a null error", async () => {
    expect((await provider(() => json({ ...ok(), error: null })).rewrite(request())).text).toBe("out")
  })
})
