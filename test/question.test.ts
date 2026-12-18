import { describe, expect, it } from "vitest"
import { ContextQuestionSource, QUESTION_LIMIT } from "../src/server/question.js"
import type { ContextMessage } from "../src/server/text.js"

const user = (id: string, text: unknown): ContextMessage => ({ id, type: "user", text })
const assistant = (id: string): ContextMessage => ({ id, type: "assistant", content: [] })
const source = (messages: ContextMessage[] | Error) =>
  new ContextQuestionSource(async () => {
    if (messages instanceof Error) throw messages
    return messages
  })

describe("ContextQuestionSource", () => {
  it("returns the last user message before the assistant message", async () => {
    const messages = [user("u1", "first"), assistant("a1"), user("u2", "second"), assistant("a2"), user("u3", "later")]
    expect(await source(messages).find("s", "a2")).toBe("second")
    expect(await source(messages).find("s", "a1")).toBe("first")
  })

  it("skips non-user messages and blank user messages between", async () => {
    const messages = [user("u1", "real question"), user("u2", "  \n"), { id: "t", type: "synthetic" }, assistant("a")]
    expect(await source(messages).find("s", "a")).toBe("real question")
  })

  it("truncates to 800 code points", async () => {
    const found = await source([user("u", "🚀".repeat(900)), assistant("a")]).find("s", "a")
    expect([...(found ?? "")]).toHaveLength(QUESTION_LIMIT)
  })

  it("is undefined when the assistant message, a user message or the listing is unavailable", async () => {
    expect(await source([assistant("a")]).find("s", "a")).toBeUndefined()
    expect(await source([user("u", "q")]).find("s", "missing")).toBeUndefined()
    expect(await source([user("u", 5), assistant("a")]).find("s", "a")).toBeUndefined()
    expect(await source(new Error("boom")).find("s", "a")).toBeUndefined()
  })
})
