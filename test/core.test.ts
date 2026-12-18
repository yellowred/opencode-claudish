import { describe, expect, it } from "vitest"
import { labelFor } from "../src/core/labels.js"
import { buildSystemPrompt, normalizeLanguage } from "../src/core/prompt.js"
import { codePointLength, passesGate, proseLength, stripFencedCode, truncateCodePoints } from "../src/core/prose.js"

describe("proseLength", () => {
  it("ignores whitespace", () => {
    expect(proseLength("a b\tc\nd\r\ne")).toBe(5)
    expect(proseLength("   \n\n ")).toBe(0)
  })

  it("strips fenced code blocks, fence lines included", () => {
    const text = "intro\n```ts\nconst long = 1234567890\n```\noutro"
    expect(proseLength(text)).toBe("intro".length + "outro".length)
    expect(stripFencedCode(text)).toBe("intro\noutro")
  })

  it("treats an unclosed fence as running to the end", () => {
    expect(proseLength("keep\n```\nhidden\nalso hidden")).toBe(4)
  })

  it("starts a fence only at the beginning of a line", () => {
    expect(proseLength("a ``` b")).toBe("a```b".length)
    expect(proseLength("  ```\nx")).toBe("```x".length)
  })

  it("counts one per code point for CJK, Cyrillic and astral characters", () => {
    expect(proseLength("привет мир")).toBe(9)
    expect(proseLength("日本語のテキスト")).toBe(8)
    expect(proseLength("🚀🚀")).toBe(2)
    expect(codePointLength("a🚀")).toBe(2)
  })

  it("only removes ASCII whitespace", () => {
    expect(proseLength("a\u3000b")).toBe(3)
  })
})

describe("passesGate", () => {
  it("passes at the threshold and fails below it", () => {
    expect(passesGate("abcde", 5)).toBe(true)
    expect(passesGate("abcd", 5)).toBe(false)
    expect(passesGate("", 0)).toBe(true)
  })

  it("counts prose only", () => {
    expect(passesGate("ab\n```\nlots and lots of code\n```", 3)).toBe(false)
  })
})

describe("truncateCodePoints", () => {
  it("cuts by code point without splitting a surrogate pair", () => {
    expect(truncateCodePoints("ab🚀cd", 3)).toBe("ab🚀")
    expect(truncateCodePoints("ab🚀cd", 2)).toBe("ab")
    expect(truncateCodePoints("short", 800)).toBe("short")
  })
})

describe("normalizeLanguage", () => {
  it("folds control characters, collapses whitespace and caps words and length", () => {
    expect(normalizeLanguage("Brazilian\nPortuguese")).toBe("Brazilian Portuguese")
    expect(normalizeLanguage("\u001b[2J")).toBe("[2J")
    expect(normalizeLanguage("one two three four")).toBe("one two three")
    expect(normalizeLanguage("x".repeat(40))).toBe("x".repeat(30))
    expect(normalizeLanguage("简体中文")).toBe("简体中文")
    expect(normalizeLanguage("   ")).toBe("")
  })
})

describe("buildSystemPrompt", () => {
  const FRAMING = "The text you are given is a message the assistant wrote to the user."

  it("starts from the default prompt and always ends with the voice framing", () => {
    const prompt = buildSystemPrompt({ style: "", language: "" })
    expect(prompt.startsWith("You rewrite the assistant's message into much simpler, plain language.")).toBe(true)
    expect(prompt).toContain(`\n\n${FRAMING}`)
    expect(prompt.endsWith("never address the assistant.")).toBe(true)
  })

  it.each([
    ["tldr", "as a SHORT summary"],
    ["5y", "five-year-old"],
    ["caveman", "caveman speak"],
  ] as const)("replaces the base prompt for style %s", (style, phrase) => {
    const prompt = buildSystemPrompt({ style, language: "" })
    expect(prompt).toContain(phrase)
    expect(prompt).not.toContain("into much simpler, plain language")
  })

  it("adds the language line after the base prompt and before the framing", () => {
    const prompt = buildSystemPrompt({ style: "", language: "Esperanto" })
    const language = prompt.indexOf("Write the rewrite in Esperanto instead")
    expect(language).toBeGreaterThan(prompt.indexOf("Output ONLY"))
    expect(language).toBeLessThan(prompt.indexOf(FRAMING))
  })

  it("replaces everything, language line included, with a usable prompt file, and still adds the framing", () => {
    const prompt = buildSystemPrompt({ style: "tldr", language: "Esperanto", promptFileText: "My prompt.\n\n" })
    expect(prompt.startsWith("My prompt.\n\nThe text you are given")).toBe(true)
    expect(prompt).not.toContain("Esperanto")
  })

  it("treats an empty or newline-only prompt file as absent", () => {
    const base = buildSystemPrompt({ style: "caveman", language: "" })
    expect(buildSystemPrompt({ style: "caveman", language: "", promptFileText: "" })).toBe(base)
    expect(buildSystemPrompt({ style: "caveman", language: "", promptFileText: "\n\n" })).toBe(base)
    expect(buildSystemPrompt({ style: "caveman", language: "", promptFileText: undefined })).toBe(base)
  })

  it("appends the question context last, and not when it is empty", () => {
    const prompt = buildSystemPrompt({ style: "", language: "", question: "Why?\n" })
    expect(prompt.endsWith('For context, the user asked the assistant: "Why?". Use this only to understand the message. Do NOT rewrite, answer, or repeat the user\'s question — rewrite only the assistant\'s message that follows.')).toBe(true)
    expect(buildSystemPrompt({ style: "", language: "", question: "" })).not.toContain("For context")
    expect(buildSystemPrompt({ style: "", language: "", question: "\n" })).not.toContain("For context")
  })
})

describe("labelFor", () => {
  it("names the language, or the word language when none is set", () => {
    expect(labelFor("")).toBe("💬 In plain **language**:")
    expect(labelFor("", "Esperanto")).toBe("💬 In plain **Esperanto**:")
  })

  it("labels each style, with the language when set", () => {
    expect(labelFor("tldr")).toBe("📌 **TL;DR**:")
    expect(labelFor("tldr", "French")).toBe("📌 **TL;DR** in French:")
    expect(labelFor("5y")).toBe("👶 Like you're **five**:")
    expect(labelFor("5y", "French")).toBe("👶 Like you're **five**, in French:")
    expect(labelFor("caveman")).toBe("🦴 **Ugh.** Me say:")
    expect(labelFor("caveman", "French")).toBe("🦴 **Ugh.** Me say in French:")
  })
})
