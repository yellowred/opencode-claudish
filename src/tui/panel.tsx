import type { Plugin } from "@opencode/plugin/tui"
import type { SyntaxStyle } from "@opentui/core"
import { createEffect, createResource, createSignal, Match, onCleanup, Show, Switch } from "solid-js"
import { SHORT_REASON, type RewriteView } from "../protocol.js"
import type { Model } from "./model.js"

export const PANEL_NAME = "claudish.rewrite"

function elapsedLabel(startedAt: number | undefined, now: number): string {
  if (startedAt === undefined) return "just started"
  const seconds = Math.max(0, Math.round((now - startedAt) / 1000))
  return `${seconds}s elapsed`
}

export interface PanelProps {
  readonly name: string
  readonly sessionID: string
}

export function RewritePanel(props: {
  input: PanelProps
  model: Model
  theme: Plugin.Context["theme"]
  syntaxStyle: SyntaxStyle
}) {
  const active = () => props.input.name === PANEL_NAME
  const [snapshot] = createResource(
    () => (active() ? { sessionID: props.input.sessionID, version: props.model.invalidations() } : false),
    (key) => props.model.fetchRewrite(key.sessionID),
  )
  const view = (): RewriteView => snapshot.latest ?? { status: "none" }

  const [now, setNow] = createSignal(Date.now())
  createEffect(() => {
    if (view().status !== "pending") return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    onCleanup(() => clearInterval(timer))
  })

  const muted = () => props.theme.text.muted
  const base = () => props.theme.text.base

  return (
    <Show when={active()}>
      <box flexDirection="column" paddingLeft={1} paddingRight={1} gap={1}>
        <text fg={muted()}>claudish · plain-English rewrite</text>
        <Switch>
          <Match when={view().status === "ready"}>
            <Show when={view().label}>
              <markdown content={view().label ?? ""} syntaxStyle={props.syntaxStyle} fg={base()} streaming={false} />
            </Show>
            <markdown content={view().text ?? ""} syntaxStyle={props.syntaxStyle} fg={base()} streaming={false} />
            <Show when={view().provider}>
              <text fg={muted()}>{[view().provider, view().model].filter(Boolean).join(" · ")}</text>
            </Show>
          </Match>
          <Match when={view().status === "pending"}>
            <text fg={base()}>Rewriting the latest answer… {elapsedLabel(view().startedAt, now())}</text>
            <text fg={muted()}>The transcript is unchanged; this panel updates when the rewrite is ready.</text>
          </Match>
          <Match when={view().status === "failed"}>
            <text fg={props.theme.text.feedback.error.base}>{`Rewrite failed: ${view().reason ?? "unknown reason"}`}</text>
            <text fg={muted()}>Run /claudish retry to try again.</text>
          </Match>
          <Match when={view().status === "skipped"}>
            <text fg={base()}>{`Skipped: ${view().reason ?? "no reason given"}`}</text>
            <Show when={view().reason === SHORT_REASON}>
              <text fg={muted()}>Run /claudish retry to rewrite it anyway.</text>
            </Show>
          </Match>
          <Match when={true}>
            <text fg={base()}>No rewrite yet.</text>
            <text fg={muted()}>
              Each finished assistant answer is rewritten in plain English here. The transcript is never modified.
            </text>
          </Match>
        </Switch>
      </box>
    </Show>
  )
}
