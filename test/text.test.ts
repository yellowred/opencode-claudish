import { describe, expect, it } from "vitest"
import { normalizeEvent, type NormalizedEvent } from "../src/server/events.js"
import {
  AuthoritativeTextSource,
  BufferedTextSource,
  FallbackTextSource,
  joinTextParts,
  fetcherFromContext,
  probeMessageFetcher,
} from "../src/server/text.js"
import { stepEnded, textEnded } from "./helpers.js"

function feed(source: BufferedTextSource, ...raw: Array<Parameters<typeof normalizeEvent>[0]>) {
  for (const item of raw) {
    const event = normalizeEvent(item) as NormalizedEvent
    source.observe(event)
  }
}

describe("BufferedTextSource", () => {
  it("joins parts by ordinal regardless of arrival order", async () => {
    const source = new BufferedTextSource()
    feed(source, textEnded("s", "m", 1, "second"), textEnded("s", "m", 0, "first"))
    expect(await source.take("s", "m")).toBe("first\n\nsecond")
  })

  it("returns undefined for unknown messages and whitespace-only text", async () => {
    const source = new BufferedTextSource()
    feed(source, textEnded("s", "blank", 0, "  \n "))
    expect(await source.take("s", "nope")).toBeUndefined()
    expect(await source.take("s", "blank")).toBeUndefined()
  })

  it("drops a failed step and deleted or reverted sessions", async () => {
    const source = new BufferedTextSource()
    feed(source, textEnded("s", "m1", 0, "a"), textEnded("s", "m2", 0, "b"), textEnded("t", "m3", 0, "c"))
    feed(source, { type: "session.step.failed", data: { sessionID: "s", assistantMessageID: "m1" } })
    expect(await source.take("s", "m1")).toBeUndefined()
    feed(source, { type: "session.revert.committed", data: { sessionID: "s", to: "x" } })
    expect(await source.take("s", "m2")).toBeUndefined()
    expect(await source.take("t", "m3")).toBe("c")
    feed(source, { type: "session.deleted", data: { sessionID: "t" } })
    expect(await source.take("t", "m3")).toBeUndefined()
  })

  it("discards text of unfinished steps on interruption but keeps ended steps", async () => {
    const source = new BufferedTextSource()
    feed(source, textEnded("s", "done", 0, "kept"), stepEnded("s", "done"), textEnded("s", "partial", 0, "lost"))
    feed(source, { type: "session.execution.interrupted", data: { sessionID: "s", reason: "user" } })
    expect(await source.take("s", "done")).toBe("kept")
    expect(await source.take("s", "partial")).toBeUndefined()
  })

  it("drops the text of a tool-call step, so an interruption has nothing provisional to keep or lose", async () => {
    const source = new BufferedTextSource()
    feed(source, textEnded("s", "m", 0, "narration"), stepEnded("s", "m", "tool-calls"))
    expect(await source.take("s", "m")).toBeUndefined()
    feed(source, textEnded("s", "m", 0, "second step"))
    feed(source, { type: "session.execution.interrupted", data: { sessionID: "s", reason: "user" } })
    expect(await source.take("s", "m")).toBeUndefined()
  })

  it("keeps the text of a step with an ambiguous finish", async () => {
    const source = new BufferedTextSource()
    feed(source, textEnded("s", "m", 0, "maybe final"), { type: "session.step.ended", data: { sessionID: "s", assistantMessageID: "m" } })
    feed(source, { type: "session.execution.interrupted", data: { sessionID: "s", reason: "user" } })
    expect(await source.take("s", "m")).toBe("maybe final")
  })

  it("evicts the least recently touched message beyond its capacity", async () => {
    const source = new BufferedTextSource(2)
    feed(source, textEnded("s", "a", 0, "A"), textEnded("s", "b", 0, "B"), textEnded("s", "a", 1, "A2"), textEnded("s", "c", 0, "C"))
    expect(source.size()).toBe(2)
    expect(await source.take("s", "b")).toBeUndefined()
    expect(await source.take("s", "a")).toBe("A\n\nA2")
  })
})

describe("AuthoritativeTextSource", () => {
  it("keeps text parts only", async () => {
    const source = new AuthoritativeTextSource(async () => [
      { type: "reasoning", text: "thinking" },
      { type: "text", text: "hello" },
      { type: "tool", text: "ignored" },
      { type: "text", text: "world" },
    ])
    expect(await source.take("s", "m")).toBe("hello\n\nworld")
  })

  it("returns undefined when the message is missing", async () => {
    expect(await new AuthoritativeTextSource(async () => undefined).take("s", "m")).toBeUndefined()
  })
})

describe("FallbackTextSource", () => {
  it("falls through when the first source throws or has nothing", async () => {
    const throwing = new AuthoritativeTextSource(async () => {
      throw new Error("offline")
    })
    const buffered = new BufferedTextSource()
    feed(buffered, textEnded("s", "m", 0, "buffered"))
    const source = new FallbackTextSource([throwing, buffered])
    expect(await source.take("s", "m")).toBe("buffered")
    expect(await source.take("s", "other")).toBeUndefined()
  })

  it("prefers the first source that has text", async () => {
    const first = new AuthoritativeTextSource(async () => [{ type: "text", text: "authoritative" }])
    const buffered = new BufferedTextSource()
    feed(buffered, textEnded("s", "m", 0, "buffered"))
    expect(await new FallbackTextSource([first, buffered]).take("s", "m")).toBe("authoritative")
  })
})

describe("probeMessageFetcher", () => {
  it("finds nothing on a session domain without message reads", () => {
    expect(probeMessageFetcher({ list: () => [] })).toBeUndefined()
    expect(probeMessageFetcher(undefined)).toBeUndefined()
  })

  it("wraps a message.get that returns content or parts", async () => {
    const fetcher = probeMessageFetcher({
      message: { get: async ({ messageID }: { messageID: string }) => ({ content: [{ type: "text", text: messageID }] }) },
    })
    expect(await fetcher?.("s", "m1")).toEqual([{ type: "text", text: "m1" }])
    const byParts = probeMessageFetcher({ message: { get: async () => ({ parts: [{ type: "text", text: "p" }] }) } })
    expect(await byParts?.("s", "m")).toEqual([{ type: "text", text: "p" }])
    const empty = probeMessageFetcher({ message: { get: async () => undefined } })
    expect(await empty?.("s", "m")).toBeUndefined()
  })
})

describe("joinTextParts", () => {
  it("trims and drops empty parts", () => {
    expect(joinTextParts([" a ", "", "  ", "b"])).toBe("a\n\nb")
    expect(joinTextParts([])).toBeUndefined()
  })
})

describe("fetcherFromContext", () => {
  it("returns the content of the matching assistant message only", async () => {
    const fetcher = fetcherFromContext(async () => [
      { id: "u1", type: "user", content: [{ type: "text", text: "question" }] },
      { id: "a1", type: "assistant", content: [{ type: "reasoning", text: "hm" }, { type: "text", text: "answer" }] },
    ])
    const parts = await fetcher("s", "a1")
    expect(await new AuthoritativeTextSource(async () => parts).take("s", "a1")).toBe("answer")
    expect(await fetcher("s", "u1")).toBeUndefined()
    expect(await fetcher("s", "missing")).toBeUndefined()
  })
})
