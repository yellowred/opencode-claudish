import type { OpenCodeClient } from "@opencode/client"
import { createSignal, type Accessor } from "solid-js"
import { parseRewriteView, parseStateView, type OverridePatch, type RewriteView, type StateView } from "../protocol.js"
import { Claudish } from "../rpc.js"

export interface Model {
  readonly state: Accessor<StateView | undefined>
  /** Increments whenever the server part reports a change; consumers refetch their snapshot. */
  readonly invalidations: Accessor<number>
  fetchRewrite(sessionID: string, retry?: boolean): Promise<RewriteView>
  setEnabled(enabled: boolean): Promise<void>
  /** Applies an override patch (an empty string clears one) and returns the resulting state. */
  setOverride(patch: OverridePatch): Promise<StateView | undefined>
  resetOverrides(): Promise<void>
  dispose(): void
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function createModel(client: OpenCodeClient): Model {
  const rpc = client.rpc(Claudish)
  const abort = new AbortController()
  const [state, setState] = createSignal<StateView | undefined>()
  const [invalidations, setInvalidations] = createSignal(0)

  const refreshState = async () => {
    try {
      setState(parseStateView(await rpc.getState({})))
    } catch {
      setState(undefined)
    }
  }

  const invalidate = () => {
    setInvalidations((n) => n + 1)
  }
  rpc.events.on("rewriteUpdated", invalidate, { signal: abort.signal })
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
      setState(parseStateView(await rpc.setOverride({ patch: { enabled } })))
    },
    async setOverride(patch) {
      const next = parseStateView(await rpc.setOverride({ patch }))
      setState(next)
      return next
    },
    async resetOverrides() {
      setState(parseStateView(await rpc.resetOverrides({})))
    },
    dispose() {
      abort.abort()
    },
  }
}
