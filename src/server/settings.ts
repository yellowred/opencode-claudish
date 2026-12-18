import { isStyle, normalizeLanguage } from "../core/prompt.js"
import { isProviderID, type Overrides, type ProviderID, type SettingSource, type Settings, type StateView } from "../protocol.js"

export const DEFAULT_OLLAMA_URL = "http://localhost:11434"
export const DEFAULT_ANTHROPIC_URL = "https://api.anthropic.com"
export const DEFAULT_OPENAI_URL = "https://api.openai.com/v1"

/** Empty means no shipped model: ollama needs one set, codex then uses the CLI's configured default. */
const DEFAULT_MODELS: Record<ProviderID, string> = {
  stub: "stub",
  ollama: "",
  anthropic: "claude-haiku-5-5",
  openai: "gpt-5.6-luna",
  codex: "",
}

export const DEFAULTS: Settings = {
  enabled: true,
  provider: "stub",
  model: "stub",
  ollamaUrl: DEFAULT_OLLAMA_URL,
  anthropicUrl: DEFAULT_ANTHROPIC_URL,
  openaiUrl: DEFAULT_OPENAI_URL,
  openaiEffort: "none",
  codexEffort: "",
  anthropicMaxTokens: 4096,
  style: "",
  language: "",
  minChars: 200,
  promptFile: "",
  timeoutMs: 45_000,
}

type Options = Readonly<Record<string, unknown>>
type Resolved<K extends keyof Settings> = { value: Settings[K]; source: SettingSource }

function pick<K extends keyof Settings>(
  key: K,
  overrides: Overrides,
  options: Options,
  valid: (value: unknown) => value is Settings[K],
  fallback: Settings[K] = DEFAULTS[key],
): Resolved<K> {
  const fromOverride = (overrides as Partial<Record<keyof Settings, unknown>>)[key]
  if (valid(fromOverride)) return { value: fromOverride, source: "override" }
  const fromOption = options[key]
  if (valid(fromOption)) return { value: fromOption, source: "option" }
  return { value: fallback, source: "default" }
}

const isBoolean = (value: unknown): value is boolean => typeof value === "boolean"
const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0
const isAnyString = (value: unknown): value is string => typeof value === "string"
const isStyleOrEmpty = (value: unknown): value is Settings["style"] => value === "" || isStyle(value)
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0
const isPositive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0
const isPositiveInteger = (value: unknown): value is number => isPositive(value) && Number.isInteger(value)

const withoutTrailingSlashes = (url: string): string => url.replace(/\/+$/, "")
const isUrl = (value: unknown): value is string => typeof value === "string" && withoutTrailingSlashes(value) !== ""

export function resolveSettings(overrides: Overrides, options: Options): StateView {
  const provider = pick("provider", {}, options, isProviderID)
  const anthropicUrl = pick("anthropicUrl", {}, options, isUrl)
  const openaiUrl = pick("openaiUrl", {}, options, isUrl)
  const openaiBase = withoutTrailingSlashes(openaiUrl.value)
  const defaultOpenai = openaiBase === DEFAULT_OPENAI_URL
  // A custom OpenAI-compatible server does not serve OpenAI's model names, so it gets no default.
  const fallbackModel = provider.value === "openai" && !defaultOpenai ? "" : DEFAULT_MODELS[provider.value]
  const model = pick("model", overrides, options, isNonEmptyString, fallbackModel)
  // An option set to "" is valid and omits the field; some compatible servers reject unknown fields.
  const openaiEffort = pick("openaiEffort", {}, options, isAnyString, defaultOpenai ? "none" : "")
  const codexEffort = pick("codexEffort", {}, options, isAnyString)
  const anthropicMaxTokens = pick("anthropicMaxTokens", {}, options, isPositiveInteger)
  const enabled = pick("enabled", overrides, options, isBoolean)
  const ollamaUrl = pick("ollamaUrl", {}, options, isNonEmptyString)
  const style = pick("style", overrides, options, isStyleOrEmpty)
  const language = pick("language", overrides, options, isAnyString)
  const minChars = pick("minChars", {}, options, isCount)
  const promptFile = pick("promptFile", {}, options, isAnyString)
  const timeoutMs = pick("timeoutMs", {}, options, isPositive)
  return {
    settings: {
      enabled: enabled.value,
      provider: provider.value,
      model: model.value,
      ollamaUrl: ollamaUrl.value,
      anthropicUrl: withoutTrailingSlashes(anthropicUrl.value),
      openaiUrl: openaiBase,
      openaiEffort: openaiEffort.value,
      codexEffort: codexEffort.value,
      anthropicMaxTokens: anthropicMaxTokens.value,
      style: style.value,
      language: normalizeLanguage(language.value),
      minChars: Math.floor(minChars.value),
      promptFile: promptFile.value,
      timeoutMs: timeoutMs.value,
    },
    provenance: {
      enabled: enabled.source,
      provider: provider.source,
      model: model.source,
      ollamaUrl: ollamaUrl.source,
      anthropicUrl: anthropicUrl.source,
      openaiUrl: openaiUrl.source,
      openaiEffort: openaiEffort.source,
      codexEffort: codexEffort.source,
      anthropicMaxTokens: anthropicMaxTokens.source,
      style: style.source,
      language: language.source,
      minChars: minChars.source,
      promptFile: promptFile.source,
      timeoutMs: timeoutMs.source,
    },
  }
}
