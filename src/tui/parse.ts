import { isStyle } from "../core/prompt.js"
import type { OverridePatch, SettingSource, Settings, StateView } from "../protocol.js"

export type Command =
  | { kind: "panel" }
  | { kind: "enabled"; enabled: boolean }
  | { kind: "reset" }
  | { kind: "retry" }
  | { kind: "override"; key: "style" | "language" | "model"; patch: OverridePatch }
  | { kind: "invalid"; message: string }

export const USAGE = "Usage: /claudish [panel|on|off|reset|retry|style [tldr|5y|caveman]|language <name>|model <name>]"

/** A bare `style`, `language` or `model` clears that override. */
export function parseCommand(input: string | undefined): Command {
  const trimmed = (input ?? "").trim()
  const [word = "", ...rest] = trimmed.split(/\s+/)
  const argument = rest.join(" ")
  switch (word) {
    case "":
    case "panel":
      return { kind: "panel" }
    case "on":
    case "off":
      return { kind: "enabled", enabled: word === "on" }
    case "reset":
      return { kind: "reset" }
    case "retry":
      return { kind: "retry" }
    case "style":
      if (argument !== "" && !isStyle(argument)) return { kind: "invalid", message: "Style must be one of tldr, 5y, caveman." }
      return { kind: "override", key: "style", patch: { style: argument === "" ? "" : (argument as OverridePatch["style"]) } }
    case "language":
      return { kind: "override", key: "language", patch: { language: argument } }
    case "model":
      if (/\s/.test(argument)) return { kind: "invalid", message: "A model name has no spaces." }
      return { kind: "override", key: "model", patch: { model: argument } }
    default:
      return { kind: "invalid", message: USAGE }
  }
}

const SOURCE_NAMES: Record<SettingSource, string> = {
  override: "set by /claudish",
  option: "from the plugin options",
  default: "the default",
}

const DEFAULT_NAMES: Partial<Record<keyof Settings, string>> = {
  style: "plain rewrite",
  language: "the message's own language",
  model: "not set",
}

/** E.g. `Style is tldr (set by /claudish).` */
export function describeSetting(state: StateView, key: "style" | "language" | "model"): string {
  const value = state.settings[key]
  const title = key.charAt(0).toUpperCase() + key.slice(1)
  const shown = value === "" ? (DEFAULT_NAMES[key] ?? "default") : value
  return `${title} is ${shown} (${SOURCE_NAMES[state.provenance[key]]}).`
}
