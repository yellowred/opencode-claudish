import { ProviderError, type RewriteProvider, type RewriteRequest, type RewriteResult } from "./provider.js"

export interface OllamaOptions {
  baseUrl: string
  timeoutMs: number
  fetch?: typeof fetch
}

export interface ChatBody {
  model: string
  stream: false
  think: false
  options: { temperature: number }
  messages: [{ role: "system"; content: string }, { role: "user"; content: string }]
}

export const TEMPERATURE = 0.3

/** Ollama's context window is a request-time default (num_ctx), so a long input can be cut without any error. */
export const INPUT_DROP_RATIO = 1.5
const CHARS_PER_TOKEN = 4

export function buildChatBody(model: string, system: string, text: string): ChatBody {
  return {
    model,
    stream: false,
    think: false,
    options: { temperature: TEMPERATURE },
    messages: [
      { role: "system", content: system },
      { role: "user", content: text },
    ],
  }
}

/** True when ollama evaluated far fewer prompt tokens than the input alone must contain. */
export function looksInputTruncated(text: string, promptEvalCount: number): boolean {
  return text.length / CHARS_PER_TOKEN > promptEvalCount * INPUT_DROP_RATIO
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

const NOT_FOUND = /not found/i

export class OllamaProvider implements RewriteProvider {
  readonly id = "ollama"
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch

  constructor(private readonly options: OllamaOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "")
    this.fetchImpl = options.fetch ?? fetch
  }

  async rewrite(request: RewriteRequest): Promise<RewriteResult> {
    const { model, system, text } = request
    const timeout = AbortSignal.timeout(this.options.timeoutMs)
    const signal = AbortSignal.any([request.signal, timeout])

    let status: number
    let raw: string
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildChatBody(model, system, text)),
        signal,
      })
      status = response.status
      raw = await response.text()
    } catch (error) {
      if (request.signal.aborted) throw request.signal.reason ?? error
      if (timeout.aborted) {
        const seconds = Math.round(this.options.timeoutMs / 1000)
        throw new ProviderError(
          "timeout",
          `ollama did not answer within ${this.options.timeoutMs} ms`,
          `the rewrite timed out after ${seconds}s; raise the timeoutMs option or use a smaller model`,
        )
      }
      throw new ProviderError(
        "unreachable",
        `cannot reach ollama at ${this.baseUrl}: ${error instanceof Error ? error.message : String(error)}`,
        `cannot reach ollama at ${this.baseUrl}; start it with \`ollama serve\``,
      )
    }

    let parsed: Record<string, unknown> | undefined
    try {
      parsed = record(JSON.parse(raw))
    } catch {
      parsed = undefined
    }
    const failure = typeof parsed?.["error"] === "string" ? parsed["error"] : ""
    if (status === 404 || NOT_FOUND.test(failure)) {
      throw new ProviderError("model_missing", failure || `HTTP ${status}`)
    }
    if (status < 200 || status >= 300 || failure !== "") {
      const detail = failure || `HTTP ${status}`
      throw new ProviderError("provider_error", detail, `ollama returned an error: ${detail}`)
    }
    if (!parsed) throw new ProviderError("provider_error", "malformed JSON from ollama", "ollama returned a response that is not valid JSON")

    if (parsed["done_reason"] === "length") {
      throw new ProviderError("truncated", "output hit the token limit")
    }
    const content = record(parsed["message"])?.["content"]
    if (typeof content !== "string" || content.length === 0) throw new ProviderError("empty", "ollama returned an empty message")

    const evaluated = parsed["prompt_eval_count"]
    if (typeof evaluated === "number" && evaluated > 0 && looksInputTruncated(text, evaluated)) {
      throw new ProviderError(
        "truncated",
        `ollama evaluated ${evaluated} prompt tokens for about ${Math.round(text.length / CHARS_PER_TOKEN)} tokens of input`,
        `the message is longer than ${model}'s context window, so ollama dropped part of it; use a model with a larger context window or raise num_ctx`,
      )
    }
    return { text: content }
  }
}
