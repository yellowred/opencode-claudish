import { describe, expect, it } from "vitest"
import { buildChatBody, INPUT_DROP_RATIO, looksInputTruncated, OllamaProvider } from "../src/server/ollama.js"
import { ProviderError } from "../src/server/provider.js"

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(typeof body === "string" ? body : JSON.stringify(body), { status }))

function provider(respond: (url: string, init: RequestInit) => Promise<Response>, timeoutMs = 5000, baseUrl = "http://ollama.test:11434/") {
  return new OllamaProvider({ baseUrl, timeoutMs, fetch: ((url: string, init: RequestInit) => respond(String(url), init)) as typeof fetch })
}

const request = (text = "hello", signal = new AbortController().signal) => ({ text, system: "sys", model: "m1", signal })

const failure = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(ProviderError)
  return error as ProviderError
}

describe("OllamaProvider request", () => {
  it("posts the chat body to /api/chat without doubling the slash", async () => {
    let seen: { url: string; init: RequestInit } | undefined
    const result = await provider((url, init) => {
      seen = { url, init }
      return json({ message: { content: "out" }, done: true })
    }).rewrite(request("the text"))
    expect(result).toEqual({ text: "out" })
    expect(seen?.url).toBe("http://ollama.test:11434/api/chat")
    expect(seen?.init.method).toBe("POST")
    expect(JSON.parse(String(seen?.init.body))).toEqual({
      model: "m1",
      stream: false,
      think: false,
      options: { temperature: 0.3 },
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "the text" },
      ],
    })
    expect(JSON.parse(String(seen?.init.body))).toEqual(buildChatBody("m1", "sys", "the text"))
  })
})

describe("OllamaProvider failures", () => {
  it("maps a refused connection to unreachable", async () => {
    const error = await failure(
      provider(() => Promise.reject(new TypeError("fetch failed"))).rewrite(request()),
    )
    expect(error.kind).toBe("unreachable")
    expect(error.userMessage).toContain("ollama serve")
    expect(error.userMessage).toContain("http://ollama.test:11434")
  })

  it("maps the timeout to timeout, using the configured limit", async () => {
    const waiting = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
      })
    const error = await failure(provider(waiting, 20).rewrite(request()))
    expect(error.kind).toBe("timeout")
  })

  it("rethrows the caller's abort reason instead of classifying it", async () => {
    const controller = new AbortController()
    const waiting = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
      })
    const pending = provider(waiting).rewrite(request("x", controller.signal))
    controller.abort(new Error("superseded"))
    await expect(pending).rejects.toThrow("superseded")
  })

  it("lets the caller's abort win when it races the timeout", async () => {
    const controller = new AbortController()
    controller.abort(new Error("already cancelled"))
    await expect(provider(() => Promise.reject(new Error("x")), 1).rewrite(request("x", controller.signal))).rejects.toThrow(
      "already cancelled",
    )
  })

  it.each([
    [404, { error: "model 'm1' not found" }],
    [404, "<html>not an api</html>"],
    [200, { error: "model 'm1' not found, try pulling it first" }],
  ])("maps a missing model (HTTP %i)", async (status, body) => {
    const error = await failure(provider(() => json(body, status)).rewrite(request()))
    expect(error.kind).toBe("model_missing")
  })

  it("maps other HTTP errors to provider_error with ollama's message", async () => {
    const error = await failure(provider(() => json({ error: "out of memory" }, 500)).rewrite(request()))
    expect(error.kind).toBe("provider_error")
    expect(error.userMessage).toContain("out of memory")
    expect((await failure(provider(() => json("bad gateway", 502)).rewrite(request()))).userMessage).toContain("HTTP 502")
  })

  it("maps malformed JSON on a 200 to provider_error", async () => {
    expect((await failure(provider(() => json("{not json")).rewrite(request()))).kind).toBe("provider_error")
    expect((await failure(provider(() => json("[1]")).rewrite(request()))).kind).toBe("provider_error")
  })

  it.each([{ message: { content: "" } }, { message: {} }, {}, { message: { content: 5 } }])("maps %j to empty", async (body) => {
    expect((await failure(provider(() => json(body)).rewrite(request()))).kind).toBe("empty")
  })

  it("discards output that hit the token limit", async () => {
    const error = await failure(
      provider(() => json({ message: { content: "half a sen" }, done: true, done_reason: "length" })).rewrite(request()),
    )
    expect(error.kind).toBe("truncated")
    expect(error.userMessage).toBeUndefined()
  })
})

describe("silent input truncation guard", () => {
  it("compares text length / 4 against prompt_eval_count * 1.5", () => {
    expect(INPUT_DROP_RATIO).toBe(1.5)
    // 100 evaluated tokens allow an estimate of up to 150, which is 600 characters.
    expect(looksInputTruncated("x".repeat(600), 100)).toBe(false)
    expect(looksInputTruncated("x".repeat(601), 100)).toBe(true)
  })

  const reply = (promptEvalCount: number | undefined) =>
    json({ message: { content: "out" }, done: true, done_reason: "stop", prompt_eval_count: promptEvalCount })

  it("accepts a response at the boundary and rejects one just over it", async () => {
    const atBoundary = await provider(() => reply(100)).rewrite(request("x".repeat(600)))
    expect(atBoundary.text).toBe("out")
    const error = await failure(provider(() => reply(100)).rewrite(request("x".repeat(601))))
    expect(error.kind).toBe("truncated")
    expect(error.userMessage).toContain("context window")
    expect(error.userMessage).toContain("m1")
  })

  it("does nothing when the response carries no usable prompt_eval_count", async () => {
    const long = request("x".repeat(100_000))
    expect((await provider(() => reply(undefined)).rewrite(long)).text).toBe("out")
    expect((await provider(() => reply(0)).rewrite(long)).text).toBe("out")
  })
})
