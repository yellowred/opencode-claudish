import type { Plugin } from "@opencode/plugin/tui"
import type { Model } from "./model.js"

export function StatusChip(props: { model: Model; theme: Plugin.Context["theme"] }) {
  const label = () => {
    const state = props.model.state()
    if (!state) return "claudish: …"
    return `claudish: ${state.settings.enabled ? "on" : "off"}`
  }
  return <text fg={props.theme.text.muted}>{label()}</text>
}
