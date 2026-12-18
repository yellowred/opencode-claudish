import { truncateCodePoints } from "../core/prose.js"
import type { ContextMessage } from "./text.js"

export const QUESTION_LIMIT = 800

export interface QuestionSource {
  /** The user message the assistant answered, truncated for use as prompt context; undefined when unavailable. */
  find(sessionID: string, assistantMessageID: string): Promise<string | undefined>
}

/** Finds the last user message before the assistant message in the session's model-context listing. */
export class ContextQuestionSource implements QuestionSource {
  constructor(private readonly readContext: (sessionID: string) => Promise<ReadonlyArray<ContextMessage>>) {}

  async find(sessionID: string, assistantMessageID: string): Promise<string | undefined> {
    try {
      const messages = await this.readContext(sessionID)
      const index = messages.findIndex((message) => message.id === assistantMessageID)
      if (index < 0) return undefined
      for (let i = index - 1; i >= 0; i--) {
        const message = messages[i]
        if (message?.type !== "user" || typeof message.text !== "string") continue
        if (message.text.trim().length > 0) return truncateCodePoints(message.text, QUESTION_LIMIT)
      }
    } catch {
      // Context only; the rewrite proceeds without it.
    }
    return undefined
  }
}
