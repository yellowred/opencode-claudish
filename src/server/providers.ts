import type { Settings } from "../protocol.js"
import { AnthropicProvider } from "./anthropic.js"
import { CodexProvider } from "./codex.js"
import { OllamaProvider } from "./ollama.js"
import { OpenAIProvider } from "./openai.js"
import { StubProvider, type RewriteProvider } from "./provider.js"
import { DEFAULT_ANTHROPIC_URL, DEFAULT_OPENAI_URL } from "./settings.js"

export type Env = Readonly<Record<string, string | undefined>>

/**
 * Builds the provider for `id`. API keys come from the environment only, and a vendor's own variable
 * is sent only to that vendor's default URL; a custom URL receives only the CLAUDISH_ key.
 */
export function createProvider(id: string, settings: Settings, env: Env): RewriteProvider | undefined {
  const { timeoutMs, anthropicUrl, openaiUrl } = settings
  switch (id) {
    case "stub":
      return new StubProvider()
    case "ollama":
      return new OllamaProvider({ baseUrl: settings.ollamaUrl, timeoutMs })
    case "anthropic": {
      const vendorKey = anthropicUrl === DEFAULT_ANTHROPIC_URL ? env["ANTHROPIC_API_KEY"] : undefined
      return new AnthropicProvider({
        baseUrl: anthropicUrl,
        apiKey: env["CLAUDISH_ANTHROPIC_KEY"] ?? vendorKey,
        maxTokens: settings.anthropicMaxTokens,
        timeoutMs,
      })
    }
    case "openai": {
      const defaultUrl = openaiUrl === DEFAULT_OPENAI_URL
      return new OpenAIProvider({
        baseUrl: openaiUrl,
        apiKey: env["CLAUDISH_OPENAI_KEY"] ?? (defaultUrl ? env["OPENAI_API_KEY"] : undefined),
        keyRequired: defaultUrl,
        effort: settings.openaiEffort,
        timeoutMs,
      })
    }
    case "codex":
      return new CodexProvider({ effort: settings.codexEffort, timeoutMs })
    default:
      return undefined
  }
}
