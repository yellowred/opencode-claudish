import type { FailureKind, NoticeKind, RewriteEvent } from "../protocol.js"

/** A key that toasted this recently is not toasted again, even after a rewrite succeeded in between. */
export const NOTICE_FLOOR_MS = 10 * 60 * 1000

export interface NoticeCounters {
  shown: number
  suppressedSame: number
  suppressedPanelOpen: number
  suppressedRecent: number
  suppressedDisabled: number
  ignoredOtherLocation: number
  noticeErrors: number
}

export interface NoticeState {
  /** `provider|model|kind` of the failure the user was last told about, or saw in the panel. */
  announcedKey: string | undefined
  /** When each key last toasted. */
  shownAt: Map<string, number>
  /** The last enabled flag seen, to spot the off-to-on transition. */
  lastEnabled: boolean | undefined
  counters: NoticeCounters
}

export function createNoticeState(): NoticeState {
  return {
    announcedKey: undefined,
    shownAt: new Map(),
    lastEnabled: undefined,
    counters: {
      shown: 0,
      suppressedSame: 0,
      suppressedPanelOpen: 0,
      suppressedRecent: 0,
      suppressedDisabled: 0,
      ignoredOtherLocation: 0,
      noticeErrors: 0,
    },
  }
}

export interface NoticeToast {
  title: string
  message: string
  variant: "error" | "warning"
}

export type NoticeInput =
  | {
      type: "rewrite"
      event: RewriteEvent
      now: number
      /** The effective `enabled` setting, when known. */
      enabled: boolean | undefined
      /** True when the claudish panel is the current panel of the event's session. */
      panelOpen: boolean
      /** Directory stamped on the event, and this TUI's own, when known. */
      eventDirectory: string | undefined
      location: string | undefined
    }
  | { type: "state"; enabled: boolean }

export type NoticeOutcome =
  | "shown"
  | "suppressedSame"
  | "suppressedPanelOpen"
  | "suppressedRecent"
  | "suppressedDisabled"
  | "ignoredOtherLocation"
  | "cleared"
  | "reset"
  | "ignored"

export interface NoticeDecision {
  outcome: NoticeOutcome
  toast?: NoticeToast
}

const GENERIC_REASON: Record<FailureKind, string> = {
  timeout: "the rewrite timed out",
  unreachable: "the rewrite provider could not be reached",
  model_missing: "the model is not available",
  provider_error: "the provider returned an error",
  empty: "the provider returned an empty rewrite",
  truncated: "the rewrite hit the model's output limit",
}

const REASON_LIMIT = 160

/** The server's reason when it is short and free of URLs and HTTP details; otherwise a fixed phrase for the kind. */
function toastReason(kind: NoticeKind | undefined, reason: string | undefined): string {
  const fallback = kind === undefined || kind === "no_model" ? "the provider returned an error" : GENERIC_REASON[kind]
  if (reason === undefined) return fallback
  const text = reason.replace(/\s+/g, " ").replace(/[.\s]+$/, "")
  if (text.length === 0 || text.length > REASON_LIMIT) return fallback
  if (/:\/\/|\bHTTP\b/i.test(text)) return fallback
  return text
}

function keyOf(event: RewriteEvent): string {
  return `${event.provider ?? ""}|${event.model ?? ""}|${event.kind ?? "unknown"}`
}

function failureToast(event: RewriteEvent): NoticeToast {
  if (event.kind === "no_model") {
    return {
      title: "claudish",
      variant: "warning",
      message: "Claudish rewrites are paused: no model is set. Use /claudish model <name>.",
    }
  }
  const where = [event.provider, event.model].filter((part) => part !== undefined && part !== "").join(" · ")
  return {
    title: "claudish",
    variant: "error",
    message: `Rewrites are failing${where === "" ? "" : ` (${where})`}: ${toastReason(event.kind, event.reason)}. Not repeated until a rewrite succeeds.`,
  }
}

/**
 * Decides whether a rewrite event deserves a toast, and updates `state` in place. The state's key
 * records what the user was last told, so the same failure across many sessions toasts once.
 */
export function decideNotice(state: NoticeState, input: NoticeInput, floorMs: number = NOTICE_FLOOR_MS): NoticeDecision {
  if (input.type === "state") {
    const turnedOn = state.lastEnabled === false && input.enabled
    state.lastEnabled = input.enabled
    if (!turnedOn) return { outcome: "ignored" }
    state.announcedKey = undefined
    state.shownAt.clear()
    return { outcome: "reset" }
  }

  const { event, counters } = { event: input.event, counters: state.counters }
  if (input.eventDirectory !== undefined && input.location !== undefined && input.eventDirectory !== input.location) {
    counters.ignoredOtherLocation++
    return { outcome: "ignoredOtherLocation" }
  }

  if (event.status === "ready") {
    const had = state.announcedKey !== undefined
    state.announcedKey = undefined
    return { outcome: had ? "cleared" : "ignored" }
  }
  const noticeable = event.status === "failed" || (event.status === "skipped" && event.kind === "no_model")
  if (!noticeable) return { outcome: "ignored" }

  if (input.enabled === false) {
    counters.suppressedDisabled++
    return { outcome: "suppressedDisabled" }
  }
  const key = keyOf(event)
  if (key === state.announcedKey) {
    counters.suppressedSame++
    return { outcome: "suppressedSame" }
  }
  if (input.panelOpen) {
    state.announcedKey = key
    counters.suppressedPanelOpen++
    return { outcome: "suppressedPanelOpen" }
  }
  const last = state.shownAt.get(key)
  if (last !== undefined && input.now - last < floorMs) {
    state.announcedKey = key
    counters.suppressedRecent++
    return { outcome: "suppressedRecent" }
  }
  state.announcedKey = key
  state.shownAt.set(key, input.now)
  counters.shown++
  return { outcome: "shown", toast: failureToast(event) }
}
