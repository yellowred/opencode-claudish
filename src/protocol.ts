import { isStyle, normalizeLanguage, type Style } from "./core/prompt.js"

export type RewriteStatus = "none" | "pending" | "ready" | "skipped" | "failed"
/** Reason of the skipped record stored for an answer below the prose threshold; `/claudish retry` overrides it. */
export const SHORT_REASON = "the answer is short"

/** Why a rewrite failed; the provider's classification, carried to the panel and to notices. */
export const FAILURE_KINDS = ["timeout", "unreachable", "model_missing", "provider_error", "empty", "truncated"] as const
export type FailureKind = (typeof FAILURE_KINDS)[number]

export function isFailureKind(value: unknown): value is FailureKind {
  return typeof value === "string" && (FAILURE_KINDS as readonly string[]).includes(value)
}

/** A failure kind, or the skipped record that asks the user to choose a model. */
export type NoticeKind = FailureKind | "no_model"

export function isNoticeKind(value: unknown): value is NoticeKind {
  return value === "no_model" || isFailureKind(value)
}

export const EVENT_REASON_LIMIT = 300
export const EVENT_NAME_LIMIT = 128

export type SettingSource = "override" | "option" | "default"

export const PROVIDER_IDS = ["stub", "ollama", "anthropic", "openai", "codex"] as const
export type ProviderID = (typeof PROVIDER_IDS)[number]

export function isProviderID(value: unknown): value is ProviderID {
  return typeof value === "string" && (PROVIDER_IDS as readonly string[]).includes(value)
}

export interface Settings {
  enabled: boolean
  provider: ProviderID
  model: string
  ollamaUrl: string
  anthropicUrl: string
  openaiUrl: string
  /** reasoning_effort sent to the openai provider; empty omits the field. */
  openaiEffort: string
  /** model_reasoning_effort passed to the codex CLI; empty keeps the CLI's own. */
  codexEffort: string
  anthropicMaxTokens: number
  style: Style | ""
  language: string
  minChars: number
  promptFile: string
  timeoutMs: number
}

export const SETTING_KEYS: ReadonlyArray<keyof Settings> = [
  "enabled",
  "provider",
  "model",
  "ollamaUrl",
  "anthropicUrl",
  "openaiUrl",
  "openaiEffort",
  "codexEffort",
  "anthropicMaxTokens",
  "style",
  "language",
  "minChars",
  "promptFile",
  "timeoutMs",
]

export interface StateView {
  settings: Settings
  provenance: { [K in keyof Settings]: SettingSource }
}

export interface RewriteView {
  status: RewriteStatus
  messageID?: string
  text?: string
  label?: string
  reason?: string
  provider?: string
  model?: string
  /** Epoch milliseconds when a pending rewrite started. */
  startedAt?: number
}

/** The payload of the `rewriteUpdated` event; everything after `status` is optional so older publishers still parse. */
export interface RewriteEvent {
  sessionID: string
  messageID: string
  status: RewriteStatus
  kind?: NoticeKind
  reason?: string
  provider?: string
  model?: string
}

export function boundedText(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`
}

export function parseRewriteEvent(value: unknown): RewriteEvent | undefined {
  if (!isRecord(value)) return undefined
  const { sessionID, messageID, status, kind, reason, provider, model } = value
  if (typeof sessionID !== "string" || typeof messageID !== "string") return undefined
  if (typeof status !== "string" || !STATUSES.includes(status)) return undefined
  const event: RewriteEvent = { sessionID, messageID, status: status as RewriteStatus }
  if (isNoticeKind(kind)) event.kind = kind
  if (typeof reason === "string") event.reason = boundedText(reason, EVENT_REASON_LIMIT)
  if (typeof provider === "string") event.provider = boundedText(provider, EVENT_NAME_LIMIT)
  if (typeof model === "string") event.model = boundedText(model, EVENT_NAME_LIMIT)
  return event
}

/** Stored overrides: an absent key falls through to the plugin option or default. */
export interface Overrides {
  enabled?: boolean
  style?: Style
  language?: string
  model?: string
}

/** An override patch: an empty string clears that override. */
export interface OverridePatch {
  enabled?: boolean
  style?: Style | ""
  language?: string
  model?: string
}

const MODEL_NAME = /^[A-Za-z0-9:._/-]{0,128}$/

const STATUSES: readonly string[] = ["none", "pending", "ready", "skipped", "failed"]
const SOURCES: readonly string[] = ["override", "option", "default"]

export type Parsed<T> = { ok: true; value: T } | { ok: false; field: string; message: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function bad(field: string, message: string): { ok: false; field: string; message: string } {
  return { ok: false, field, message }
}

export function parseGetRewriteInput(
  input: unknown,
): Parsed<{ sessionID: string; messageID?: string; retry: boolean }> {
  if (!isRecord(input)) return bad("input", "expected an object")
  const { sessionID, messageID, retry } = input
  if (typeof sessionID !== "string" || sessionID.length === 0) return bad("sessionID", "expected a non-empty string")
  if (messageID !== undefined && (typeof messageID !== "string" || messageID.length === 0))
    return bad("messageID", "expected a non-empty string")
  if (retry !== undefined && typeof retry !== "boolean") return bad("retry", "expected a boolean")
  return {
    ok: true,
    value: { sessionID, ...(messageID === undefined ? {} : { messageID }), retry: retry === true },
  }
}

export function parseOverridePatch(input: unknown): Parsed<OverridePatch> {
  if (!isRecord(input)) return bad("input", "expected an object")
  const patch = input["patch"]
  if (!isRecord(patch)) return bad("patch", "expected an object")
  for (const key of Object.keys(patch)) {
    if (key !== "enabled" && key !== "style" && key !== "language" && key !== "model")
      return bad(`patch.${key}`, "unknown override")
  }
  const value: OverridePatch = {}
  const { enabled, style, language, model } = patch
  if (enabled !== undefined) {
    if (typeof enabled !== "boolean") return bad("patch.enabled", "expected a boolean")
    value.enabled = enabled
  }
  if (style !== undefined) {
    if (style !== "" && !isStyle(style)) return bad("patch.style", "expected one of tldr, 5y, caveman, or an empty string")
    value.style = style
  }
  if (language !== undefined) {
    if (typeof language !== "string") return bad("patch.language", "expected a string")
    value.language = normalizeLanguage(language)
  }
  if (model !== undefined) {
    if (typeof model !== "string" || !MODEL_NAME.test(model))
      return bad("patch.model", "expected a model name (letters, digits and : . _ / -)")
    value.model = model
  }
  return { ok: true, value }
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" ? value : undefined
}

export function parseRewriteView(value: unknown): RewriteView {
  if (!isRecord(value) || typeof value["status"] !== "string" || !STATUSES.includes(value["status"]))
    return { status: "failed", reason: "unreadable response from the claudish server part" }
  const view: RewriteView = { status: value["status"] as RewriteStatus }
  const messageID = optionalString(value, "messageID")
  const text = optionalString(value, "text")
  const label = optionalString(value, "label")
  const reason = optionalString(value, "reason")
  const provider = optionalString(value, "provider")
  const model = optionalString(value, "model")
  if (messageID !== undefined) view.messageID = messageID
  if (text !== undefined) view.text = text
  if (label !== undefined) view.label = label
  if (reason !== undefined) view.reason = reason
  if (provider !== undefined) view.provider = provider
  if (model !== undefined) view.model = model
  if (typeof value["startedAt"] === "number") view.startedAt = value["startedAt"]
  return view
}

export function parseStateView(value: unknown): StateView | undefined {
  if (!isRecord(value)) return undefined
  const settings = value["settings"]
  const provenance = value["provenance"]
  if (!isRecord(settings) || !isRecord(provenance)) return undefined
  const { enabled, provider, model, ollamaUrl, style, language, minChars, promptFile, timeoutMs } = settings
  const { anthropicUrl, openaiUrl, openaiEffort, codexEffort, anthropicMaxTokens } = settings
  if (
    typeof enabled !== "boolean" ||
    !isProviderID(provider) ||
    typeof model !== "string" ||
    typeof ollamaUrl !== "string" ||
    typeof anthropicUrl !== "string" ||
    typeof openaiUrl !== "string" ||
    typeof openaiEffort !== "string" ||
    typeof codexEffort !== "string" ||
    typeof anthropicMaxTokens !== "number" ||
    !(style === "" || isStyle(style)) ||
    typeof language !== "string" ||
    typeof minChars !== "number" ||
    typeof promptFile !== "string" ||
    typeof timeoutMs !== "number"
  )
    return undefined
  const sources: Partial<Record<keyof Settings, SettingSource>> = {}
  for (const key of SETTING_KEYS) {
    const item = provenance[key]
    if (typeof item !== "string" || !SOURCES.includes(item)) return undefined
    sources[key] = item as SettingSource
  }
  return {
    settings: {
      enabled,
      provider,
      model,
      ollamaUrl,
      anthropicUrl,
      openaiUrl,
      openaiEffort,
      codexEffort,
      anthropicMaxTokens,
      style,
      language,
      minChars,
      promptFile,
      timeoutMs,
    },
    provenance: sources as StateView["provenance"],
  }
}
