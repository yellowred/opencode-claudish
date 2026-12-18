import { readFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { labelFor } from "../src/core/labels.js"
import { buildSystemPrompt, type Style } from "../src/core/prompt.js"
import { truncateCodePoints } from "../src/core/prose.js"
import { buildChatBody, OllamaProvider } from "../src/server/ollama.js"
import { QUESTION_LIMIT } from "../src/server/question.js"

interface Fixture {
  name: string
  style: Style | ""
  language: string
  text: string
  question?: string
  promptFileText?: string
  model: string
  label: string
  request: { url: string; body: unknown }
}

// Captured from the original rewrite.sh by scripts/capture-parity.mjs.
const fixtures: Fixture[] = JSON.parse(readFileSync(new URL("./fixtures/parity.json", import.meta.url), "utf8"))

const systemFor = (fixture: Fixture) =>
  buildSystemPrompt({
    style: fixture.style,
    language: fixture.language,
    promptFileText: fixture.promptFileText,
    question: fixture.question === undefined ? undefined : truncateCodePoints(fixture.question, QUESTION_LIMIT),
  })

describe("parity with the original rewrite.sh", () => {
  it("covers the agreed cases", () => {
    expect(fixtures.map((fixture) => fixture.name)).toEqual([
      "default",
      "tldr",
      "language-esperanto",
      "5y-language",
      "caveman-no-question",
      "prompt-file",
    ])
  })

  describe.each(fixtures)("$name", (fixture) => {
    it("builds the same request body", () => {
      expect(buildChatBody(fixture.model, systemFor(fixture), fixture.text)).toEqual(fixture.request.body)
    })

    it("builds the same system prompt text", () => {
      const body = fixture.request.body as { messages: Array<{ content: string }> }
      expect(systemFor(fixture)).toBe(body.messages[0]?.content)
    })

    it("prints the same label", () => {
      expect(labelFor(fixture.style, fixture.language)).toBe(fixture.label)
    })
  })

  it("truncates a long question like jq does", () => {
    const fixture = fixtures[0]
    expect(fixture?.question && [...fixture.question].length).toBeGreaterThan(QUESTION_LIMIT)
    expect(fixture && systemFor(fixture)).toContain(`${truncateCodePoints(fixture?.question ?? "", QUESTION_LIMIT)}". Use this only`)
  })

  describe("over HTTP", () => {
    let server: Server
    let received: Array<{ url: string | undefined; body: unknown }> = []
    let baseUrl = ""

    beforeAll(async () => {
      server = createServer((request, response) => {
        let raw = ""
        request.on("data", (chunk) => (raw += chunk))
        request.on("end", () => {
          received.push({ url: request.url, body: JSON.parse(raw) })
          response.setHeader("Content-Type", "application/json")
          response.end(JSON.stringify({ message: { content: "REWRITE" }, done: true, done_reason: "stop" }))
        })
      })
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    })
    afterAll(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        }),
    )

    it.each(fixtures)("sends the captured request for $name", async (fixture) => {
      received = []
      const provider = new OllamaProvider({ baseUrl, timeoutMs: 5000 })
      const result = await provider.rewrite({
        text: fixture.text,
        system: systemFor(fixture),
        model: fixture.model,
        signal: new AbortController().signal,
      })
      expect(result.text).toBe("REWRITE")
      expect(received).toEqual([{ url: fixture.request.url, body: fixture.request.body }])
    })
  })
})
