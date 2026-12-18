import { checkedKey, expectSuccess, missingKey, modelMissing, postJson, record, type Vendor } from "./http.js"
import { ProviderError, type RewriteProvider, type RewriteRequest, type RewriteResult } from "./provider.js"

export interface OpenAIOptions {
  baseUrl: string
  apiKey: string | undefined
  /** OpenAI itself rejects keyless requests; local compatible servers accept them. */
  keyRequired: boolean
  /** Empty omits reasoning_effort. */
  effort: string
  timeoutMs: number
  fetch?: typeof fetch
}

const VENDOR: Vendor = {
  name: "OpenAI",
  urlHint: "openaiUrl option is an OpenAI-compatible API base URL, usually ending in /v1",
}

export class OpenAIProvider implements RewriteProvider {
  readonly id = "openai"
  constructor(private readonly options: OpenAIOptions) {}

  async rewrite(request: RewriteRequest): Promise<RewriteResult> {
    const { apiKey, baseUrl, effort, keyRequired, timeoutMs } = this.options
    if (!apiKey && keyRequired) throw missingKey(VENDOR, "CLAUDISH_OPENAI_KEY or OPENAI_API_KEY")
    const key = apiKey ? checkedKey(apiKey, VENDOR) : undefined
    const reply = await postJson({
      url: `${baseUrl}/chat/completions`,
      base: baseUrl,
      headers: { "Content-Type": "application/json", ...(key === undefined ? {} : { Authorization: `Bearer ${key}` }) },
      // No sampling parameters or token cap: reasoning models reject sampling, and compatible servers disagree on the cap's name.
      body: {
        model: request.model,
        messages: [
          { role: "system", content: request.system },
          { role: "user", content: request.text },
        ],
        ...(effort === "" ? {} : { reasoning_effort: effort }),
      },
      signal: request.signal,
      timeoutMs,
      fetch: this.options.fetch ?? fetch,
      secret: key,
    })
    const failure = reply.body?.["error"]
    const error = record(failure)
    if (error?.["code"] === "model_not_found") throw modelMissing(VENDOR, request.model)
    const message = typeof failure === "string" ? failure : error?.["message"]
    const body = expectSuccess(reply, VENDOR, typeof message === "string" ? message : "", key)

    const choice = record(Array.isArray(body["choices"]) ? body["choices"][0] : undefined)
    if (choice?.["finish_reason"] === "length") {
      throw new ProviderError(
        "truncated",
        "output hit the token limit",
        "the rewrite hit the model's output-token limit and was discarded rather than shown half-finished; use a shorter message, or raise the completion cap if you run the server yourself",
      )
    }
    const content = record(choice?.["message"])?.["content"]
    if (typeof content !== "string" || content === "") throw new ProviderError("empty", "OpenAI returned no text")
    return { text: content }
  }
}
