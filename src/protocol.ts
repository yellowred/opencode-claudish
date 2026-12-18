export type RewriteStatus = "none" | "pending" | "ready" | "skipped" | "failed"
export type SettingSource = "override" | "option" | "default"

export interface Settings {
  enabled: boolean
  provider: string
  model: string
}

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
  /** Epoch milliseconds when a pending rewrite started. */
  startedAt?: number
}

export interface Overrides {
  enabled?: boolean
}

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

export function parseOverridePatch(input: unknown): Parsed<Overrides> {
  if (!isRecord(input)) return bad("input", "expected an object")
  const patch = input["patch"]
  if (!isRecord(patch)) return bad("patch", "expected an object")
  for (const key of Object.keys(patch)) {
    if (key !== "enabled") return bad(`patch.${key}`, "unknown override")
  }
  const enabled = patch["enabled"]
  if (enabled !== undefined && typeof enabled !== "boolean") return bad("patch.enabled", "expected a boolean")
  return { ok: true, value: enabled === undefined ? {} : { enabled } }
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
  if (messageID !== undefined) view.messageID = messageID
  if (text !== undefined) view.text = text
  if (label !== undefined) view.label = label
  if (reason !== undefined) view.reason = reason
  if (typeof value["startedAt"] === "number") view.startedAt = value["startedAt"]
  return view
}

export function parseStateView(value: unknown): StateView | undefined {
  if (!isRecord(value)) return undefined
  const settings = value["settings"]
  const provenance = value["provenance"]
  if (!isRecord(settings) || !isRecord(provenance)) return undefined
  const { enabled, provider, model } = settings
  if (typeof enabled !== "boolean" || typeof provider !== "string" || typeof model !== "string") return undefined
  const source = (key: string): SettingSource | undefined => {
    const item = provenance[key]
    return typeof item === "string" && SOURCES.includes(item) ? (item as SettingSource) : undefined
  }
  const enabledSource = source("enabled")
  const providerSource = source("provider")
  const modelSource = source("model")
  if (!enabledSource || !providerSource || !modelSource) return undefined
  return {
    settings: { enabled, provider, model },
    provenance: { enabled: enabledSource, provider: providerSource, model: modelSource },
  }
}
