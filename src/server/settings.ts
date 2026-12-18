import { isStyle, normalizeLanguage } from "../core/prompt.js"
import { isProviderID, type Overrides, type SettingSource, type Settings, type StateView } from "../protocol.js"

export const DEFAULT_OLLAMA_URL = "http://localhost:11434"

export const DEFAULTS: Settings = {
  enabled: true,
  provider: "stub",
  model: "stub",
  ollamaUrl: DEFAULT_OLLAMA_URL,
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

export function resolveSettings(overrides: Overrides, options: Options): StateView {
  const provider = pick("provider", {}, options, isProviderID)
  // Only the stub has a shipped model; any other provider must be told which model to use.
  const model = pick("model", overrides, options, isNonEmptyString, provider.value === "stub" ? DEFAULTS.model : "")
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
      style: style.source,
      language: language.source,
      minChars: minChars.source,
      promptFile: promptFile.source,
      timeoutMs: timeoutMs.source,
    },
  }
}
