import { truncateCodePoints } from "./prose.js"

export type Style = "tldr" | "5y" | "caveman"
export const STYLES: readonly Style[] = ["tldr", "5y", "caveman"]

export function isStyle(value: unknown): value is Style {
  return typeof value === "string" && (STYLES as readonly string[]).includes(value)
}

const DEFAULT_PROMPT =
  "You rewrite the assistant's message into much simpler, plain language. Write the rewrite in the same language as the message you are rewriting. Keep every fact, name, number, and file path. Use short sentences and everyday words. Leave fenced code blocks unchanged. Output ONLY the rewritten message with no preamble, labels, or commentary."

const STYLE_PROMPTS: Record<Style, string> = {
  tldr: "You rewrite the assistant's message as a SHORT summary in simple, plain language. This is a simplification, NOT a translation: it must be clearly shorter than the original — aim for half its length or less. Keep the key facts, decisions, numbers, and file paths; drop repetitions, hedges, and secondary detail. Keep technical terms, commands, and identifiers in their original form. Omit fenced code blocks (the original text is always in the transcript). Write the rewrite in the same language as the message you are rewriting. Output ONLY the rewritten message with no preamble, labels, or commentary.",
  "5y": "You rewrite the assistant's message as if explaining it to a five-year-old: very simple words, short sentences, a friendly tone, and simple comparisons for hard ideas. Keep every important fact, name, number, and file path accurate. Keep technical terms, commands, and identifiers in their original form. Leave fenced code blocks unchanged. Write the rewrite in the same language as the message you are rewriting. Output ONLY the rewritten message with no preamble, labels, or commentary.",
  caveman:
    "You rewrite the assistant's message as blunt caveman speak: very short sentences, simple forceful words, no articles, present tense. Grunt where a sentence would only hedge. Keep every important fact, name, number, and file path accurate — caveman is dumb about grammar, never about facts. Keep technical terms, commands, identifiers, and file paths exactly as written; do not cave-speak them. Leave fenced code blocks unchanged. Write the rewrite in the same language as the message you are rewriting. Output ONLY the rewritten message with no preamble, labels, or commentary.",
}

const languageLine = (language: string) =>
  `Write the rewrite in ${language} instead, whatever language the assistant's message is in. Use ${language} for all prose, including headings and lists. Keep code, identifiers, file paths, commands, and quoted output exactly as they are.`

const VOICE_FRAMING =
  'The text you are given is a message the assistant wrote to the user. In it, "I", "me", and "my" refer to the assistant; "you" and "your" refer to the user. Keep that same point of view in the rewrite — never swap the two, and never address the assistant.'

const questionLine = (question: string) =>
  `For context, the user asked the assistant: "${question}". Use this only to understand the message. Do NOT rewrite, answer, or repeat the user's question — rewrite only the assistant's message that follows.`

export interface PromptInput {
  style: Style | ""
  language: string
  /** Contents of the prompt file; empty or undefined means no usable file. */
  promptFileText?: string | undefined
  /** The user's question, already truncated by the caller. */
  question?: string | undefined
}

// Shell command substitution drops trailing newlines from file and transcript text.
const dropTrailingNewlines = (text: string) => text.replace(/\n+$/, "")

export function buildSystemPrompt(input: PromptInput): string {
  let system = input.style === "" ? DEFAULT_PROMPT : STYLE_PROMPTS[input.style]
  if (input.language !== "") system = `${system}\n\n${languageLine(input.language)}`
  const custom = dropTrailingNewlines(input.promptFileText ?? "")
  if (custom !== "") system = custom
  system = `${system}\n\n${VOICE_FRAMING}`
  const question = dropTrailingNewlines(input.question ?? "")
  if (question !== "") system = `${system}\n\n${questionLine(question)}`
  return system
}

const MAX_LANGUAGE_WORDS = 3
const MAX_LANGUAGE_CODE_POINTS = 30

/**
 * Reduces a configured language to a short name: the value lands in the system prompt and on screen,
 * so control characters become spaces and anything past three words or 30 code points is dropped.
 */
export function normalizeLanguage(value: string): string {
  const folded = Array.from(value, (char) => {
    const code = char.codePointAt(0) ?? 0
    return code < 32 || code === 127 || (code >= 128 && code <= 159) ? " " : char
  }).join("")
  const words = folded.split(/\s+/).filter((word) => word.length > 0)
  return truncateCodePoints(words.slice(0, MAX_LANGUAGE_WORDS).join(" "), MAX_LANGUAGE_CODE_POINTS)
}
