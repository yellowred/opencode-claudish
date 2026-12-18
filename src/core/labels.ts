import type { Style } from "./prompt.js"

/** The label line shown above a rewrite; the original wraps it in separators, the panel renders it as a header. */
export function labelFor(style: Style | "", language = ""): string {
  const inLanguage = language === "" ? "" : ` in ${language}`
  switch (style) {
    case "tldr":
      return `📌 **TL;DR**${inLanguage}:`
    case "5y":
      return `👶 Like you're **five**${language === "" ? "" : `, in ${language}`}:`
    case "caveman":
      return `🦴 **Ugh.** Me say${inLanguage}:`
    default:
      return `💬 In plain **${language === "" ? "language" : language}**:`
  }
}
