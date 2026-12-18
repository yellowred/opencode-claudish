export type ProviderErrorKind =
  | "timeout"
  | "unreachable"
  | "model_missing"
  | "provider_error"
  | "empty"
  | "truncated"

export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
    /** Reason shown to the user in place of the generic one for this kind. */
    readonly userMessage?: string,
  ) {
    super(message)
    this.name = "ProviderError"
  }
}

export interface RewriteRequest {
  text: string
  system: string
  model: string
  signal: AbortSignal
}

export interface RewriteResult {
  text: string
}

export interface RewriteProvider {
  readonly id: string
  rewrite(request: RewriteRequest): Promise<RewriteResult>
}

export interface StubOptions {
  /** Words kept from the input. */
  words?: number
  delayMs?: number
  fail?: ProviderErrorKind
}

export const STUB_PREFIX = "[stub rewrite]"

/** Deterministic placeholder provider: no model call, output derived only from the input text. */
export class StubProvider implements RewriteProvider {
  readonly id = "stub"
  constructor(private readonly options: StubOptions = {}) {}

  async rewrite(request: RewriteRequest): Promise<RewriteResult> {
    const { delayMs = 0, fail, words = 40 } = this.options
    if (delayMs > 0) await sleep(delayMs, request.signal)
    request.signal.throwIfAborted()
    if (fail === "timeout") throw new ProviderError("timeout", "stub provider: injected timeout")
    if (fail === "unreachable") throw new ProviderError("unreachable", "stub provider: injected unreachable")
    if (fail !== undefined && fail !== "empty") throw new ProviderError(fail, `stub provider: injected ${fail}`)
    if (fail === "empty") return { text: "" }
    const tokens = request.text.split(/\s+/).filter((token) => token.length > 0)
    const kept = tokens.slice(0, words).join(" ")
    const ellipsis = tokens.length > words ? " …" : ""
    return { text: `${STUB_PREFIX} ${kept}${ellipsis}` }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}
