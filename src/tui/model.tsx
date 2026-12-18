// .tsx with no JSX on purpose: the host swaps "solid-js" for its own Solid runtime only in .tsx/.jsx
// files. In a .ts file these signals would belong to a second Solid copy, and the host's components
// would read them without subscribing (the chip and panel would freeze at their mount-time values).
import type { OpenCodeClient } from "@opencode/client"
import { createSignal, type Accessor } from "solid-js"
import {
  createNoticeState,
  decideNotice,
  type NoticeCounters,
  type NoticeToast,
} from "../core/notices.js"
import { parseRewriteEvent, parseRewriteView, parseStateView, type OverridePatch, type RewriteView, type StateView } from "../protocol.js"
import { Claudish } from "../rpc.js"

export interface NoticeOptions {
  /** This TUI's directory; events stamped with another one are ignored. */
  location?: string
  /** True when the claudish panel is the current panel of the session. */
  panelOpen: (sessionID: string) => boolean
  toast: (toast: NoticeToast) => void
  now?: () => number
}

export interface Model {
  readonly state: Accessor<StateView | undefined>
  /** Increments whenever the server part reports a change; consumers refetch their snapshot. */
  readonly invalidations: Accessor<number>
  fetchRewrite(sessionID: string, retry?: boolean): Promise<RewriteView>
  setEnabled(enabled: boolean): Promise<void>
  /** Applies an override patch (an empty string clears one) and returns the resulting state. */
  setOverride(patch: OverridePatch): Promise<StateView | undefined>
  resetOverrides(): Promise<void>
  /** Snapshot of the failure-notice counters. */
  noticeCounters(): NoticeCounters
  dispose(): void
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function createModel(client: OpenCodeClient, notices?: NoticeOptions): Model {
  const rpc = client.rpc(Claudish)
  const abort = new AbortController()
  const [state, setState] = createSignal<StateView | undefined>()
  const [invalidations, setInvalidations] = createSignal(0)

  const noticeState = createNoticeState()

  const applyState = (next: StateView | undefined) => {
    setState(next)
    if (!next || !notices) return
    try {
      decideNotice(noticeState, { type: "state", enabled: next.settings.enabled })
    } catch {
      noticeState.counters.noticeErrors++
    }
  }

  const refreshState = async () => {
    try {
      applyState(parseStateView(await rpc.getState({})))
    } catch {
      setState(undefined)
    }
  }

  const invalidate = () => {
    setInvalidations((n) => n + 1)
  }
  rpc.events.on("rewriteUpdated", invalidate, { signal: abort.signal })
  if (notices) {
    // A separate registration: the host stops delivering to a handler that throws, and a failure
    // here must never stop the panel's invalidations above. Toasts come from events only, never
    // from RPC responses, which may describe a record from long ago.
    rpc.events.on(
      "rewriteUpdated",
      (event) => {
        try {
          const parsed = parseRewriteEvent(event.data)
          if (!parsed) return
          const decision = decideNotice(noticeState, {
            type: "rewrite",
            event: parsed,
            now: (notices.now ?? Date.now)(),
            enabled: state()?.settings.enabled,
            panelOpen: notices.panelOpen(parsed.sessionID),
            eventDirectory: event.location?.directory,
            location: notices.location,
          })
          if (decision.toast) notices.toast(decision.toast)
        } catch {
          noticeState.counters.noticeErrors++
        }
      },
      { signal: abort.signal },
    )
  }
  rpc.events.on(
    "stateUpdated",
    () => {
      void refreshState()
      invalidate()
    },
    { signal: abort.signal },
  )
  void refreshState()

  return {
    state,
    invalidations,
    async fetchRewrite(sessionID, retry = false) {
      try {
        return parseRewriteView(await rpc.getRewrite({ sessionID, ...(retry ? { retry } : {}) }))
      } catch (error) {
        return { status: "failed", reason: `could not reach the claudish server part: ${describe(error)}` }
      }
    },
    async setEnabled(enabled) {
      applyState(parseStateView(await rpc.setOverride({ patch: { enabled } })))
    },
    async setOverride(patch) {
      const next = parseStateView(await rpc.setOverride({ patch }))
      applyState(next)
      return next
    },
    async resetOverrides() {
      applyState(parseStateView(await rpc.resetOverrides({})))
    },
    noticeCounters: () => ({ ...noticeState.counters }),
    dispose() {
      abort.abort()
    },
  }
}
