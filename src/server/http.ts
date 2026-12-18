import { ProviderError } from "./provider.js"

export interface PostJsonOptions {
  url: string
  /** The configured base URL, named when the endpoint cannot be reached. */
  base: string
  headers: Record<string, string>
  body: unknown
  signal: AbortSignal
  timeoutMs: number
  fetch: typeof fetch
  /** The API key, removed from every error text. */
  secret: string | undefined
}

export interface JsonReply {
  status: number
  /** Undefined when the response body is not a JSON object. */
  body: Record<string, unknown> | undefined
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

export function redact(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join("[redacted]") : text
}

/** Posts JSON; rejects with the caller's abort reason, or a timeout or unreachable ProviderError. */
export async function postJson(options: PostJsonOptions): Promise<JsonReply> {
  const timeout = AbortSignal.timeout(options.timeoutMs)
  let status: number
  let raw: string
  try {
    const response = await options.fetch(options.url, {
      method: "POST",
      headers: options.headers,
      body: JSON.stringify(options.body),
      signal: AbortSignal.any([options.signal, timeout]),
      // A followed redirect would carry the x-api-key header to another host.
      redirect: "manual",
    })
    status = response.status
    raw = await response.text()
  } catch (error) {
    if (options.signal.aborted) throw options.signal.reason ?? error
    if (timeout.aborted) {
      const seconds = Math.round(options.timeoutMs / 1000)
      throw new ProviderError(
        "timeout",
        `no answer from ${options.base} within ${options.timeoutMs} ms`,
        `the rewrite timed out after ${seconds}s; raise the timeoutMs option`,
      )
    }
    const detail = error instanceof Error ? error.message : String(error)
    throw new ProviderError(
      "unreachable",
      redact(`cannot reach ${options.base}: ${detail}`, options.secret),
      redact(`cannot reach ${options.base}`, options.secret),
    )
  }
  try {
    return { status, body: record(JSON.parse(raw)) }
  } catch {
    return { status, body: undefined }
  }
}

export interface Vendor {
  name: "Anthropic" | "OpenAI"
  /** Completes "check that the …" for an error status that carries no message. */
  urlHint: string
}

/** Throws for a reply that is not a 2xx JSON object free of an error message. */
export function expectSuccess(
  reply: JsonReply,
  vendor: Vendor,
  errorMessage: string,
  secret: string | undefined,
): Record<string, unknown> {
  const { status, body } = reply
  const fail = (message: string, userMessage = message) => new ProviderError("provider_error", message, userMessage)
  if (errorMessage !== "") {
    const detail = redact(errorMessage, secret)
    throw fail(detail, `${vendor.name} API error: ${detail}`)
  }
  if (status >= 500 || status === 429) throw fail(`HTTP ${status} from the endpoint; it may be down, overloaded, or rate-limiting`)
  if (status < 200 || status >= 300) throw fail(`HTTP ${status} with no error message in the response; check that the ${vendor.urlHint}`)
  if (!body) throw fail(`${vendor.name} returned a response that is not valid JSON`)
  return body
}

export function modelMissing(vendor: Vendor, model: string): ProviderError {
  const message = `${vendor.name} has no model named ${model}; set another with /claudish model <name>`
  return new ProviderError("model_missing", message, message)
}

/** Returns the key to send; rejects one that a header error message could echo back. */
export function checkedKey(key: string, vendor: Vendor): string {
  if (/^[\x20-\x7e]*$/.test(key)) return key
  const message = `the ${vendor.name} API key contains characters that are not printable ASCII; nothing was sent`
  throw new ProviderError("provider_error", message, message)
}

export function missingKey(vendor: Vendor, names: string): ProviderError {
  const message = `no ${vendor.name} API key in the opencode server's environment; set ${names}`
  return new ProviderError("provider_error", message, message)
}
