import type { Overrides, SettingSource, Settings, StateView } from "../protocol.js"

export const DEFAULTS: Settings = { enabled: true, provider: "stub", model: "stub" }

function pick<K extends keyof Settings>(
  key: K,
  overrides: Overrides,
  options: Readonly<Record<string, unknown>>,
): { value: Settings[K]; source: SettingSource } {
  const fromOverride = (overrides as Partial<Settings>)[key]
  if (fromOverride !== undefined) return { value: fromOverride, source: "override" }
  const fromOption = options[key]
  if (typeof fromOption === typeof DEFAULTS[key]) return { value: fromOption as Settings[K], source: "option" }
  return { value: DEFAULTS[key], source: "default" }
}

export function resolveSettings(overrides: Overrides, options: Readonly<Record<string, unknown>>): StateView {
  const enabled = pick("enabled", overrides, options)
  const provider = pick("provider", overrides, options)
  const model = pick("model", overrides, options)
  return {
    settings: { enabled: enabled.value, provider: provider.value, model: model.value },
    provenance: { enabled: enabled.source, provider: provider.source, model: model.source },
  }
}
