import { checkedKey, expectSuccess, missingKey, modelMissing, postJson, record, type Vendor } from "./http.js"
import { ProviderError, type RewriteProvider, type RewriteRequest, type RewriteResult } from "./provider.js"

export interface AnthropicOptions {
  baseUrl: string
  apiKey: string | undefined
  maxTokens: number
  timeoutMs: number
  fetch?: typeof fetch
}

const VENDOR: Vendor = { name: "Anthropic", urlHint: "anthropicUrl option is an Anthropic-compatible API base URL" }

export class AnthropicProvider implements RewriteProvider {
  readonly id = "anthropic"
  constructor(private readonly options: AnthropicOptions) {}

  async rewrite(request: RewriteRequest): Promise<RewriteResult> {
    const { apiKey, baseUrl, maxTokens, timeoutMs } = this.options
    if (!apiKey) throw missingKey(VENDOR, "CLAUDISH_ANTHROPIC_KEY or ANTHROPIC_API_KEY")
    const key = checkedKey(apiKey, VENDOR)
    const reply = await postJson({
      url: `${baseUrl}/v1/messages`,
      base: baseUrl,
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
      // No sampling parameters: current Anthropic models reject them.
      body: {
        model: request.model,
        max_tokens: maxTokens,
        system: request.system,
        messages: [{ role: "user", content: request.text }],
      },
      signal: request.signal,
      timeoutMs,
      fetch: this.options.fetch ?? fetch,
      secret: key,
    })
    const error = record(reply.body?.["error"])
    if (reply.status === 404 && error?.["type"] === "not_found_error") throw modelMissing(VENDOR, request.model)
    const message = error?.["message"]
    const body = expectSuccess(reply, VENDOR, typeof message === "string" ? message : "", key)

    if (body["stop_reason"] === "max_tokens") {
      throw new ProviderError(
        "truncated",
        "output hit max_tokens",
        `the rewrite hit the anthropicMaxTokens output cap (${maxTokens} tokens) and was discarded rather than shown half-finished; raise the anthropicMaxTokens option`,
      )
    }
    const blocks = Array.isArray(body["content"]) ? body["content"] : []
    const text = blocks
      .map((block) => record(block))
      .map((block) => (block?.["type"] === "text" && typeof block["text"] === "string" ? block["text"] : ""))
      .join("")
    if (text === "") throw new ProviderError("empty", "Anthropic returned no text")
    return { text }
  }
}
