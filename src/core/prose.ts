const FENCE = /^```/
// Matches `tr -d '[:space:]'`: ASCII whitespace only, so a CJK ideographic space still counts.
const ASCII_WHITESPACE = /[ \t\n\v\f\r]/g

export function stripFencedCode(text: string): string {
  let inFence = false
  const kept: string[] = []
  for (const line of text.split("\n")) {
    if (FENCE.test(line)) {
      inFence = !inFence
      continue
    }
    if (!inFence) kept.push(line)
  }
  return kept.join("\n")
}

export function codePointLength(text: string): number {
  let count = 0
  for (const _ of text) count++
  return count
}

/** Non-space code points left once fenced code blocks are removed. */
export function proseLength(text: string): number {
  return codePointLength(stripFencedCode(text).replace(ASCII_WHITESPACE, ""))
}

export function passesGate(text: string, minChars: number): boolean {
  return proseLength(text) >= minChars
}

/** Keeps the first `limit` code points without splitting a surrogate pair. */
export function truncateCodePoints(text: string, limit: number): string {
  let count = 0
  let end = 0
  for (const point of text) {
    if (count === limit) break
    count++
    end += point.length
  }
  return text.slice(0, end)
}
