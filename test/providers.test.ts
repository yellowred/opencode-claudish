import { afterEach, describe, expect, it, vi } from "vitest"
import { createProvider, type Env } from "../src/server/providers.js"
import { resolveSettings } from "../src/server/settings.js"
import { json, request, SECRET } from "./provider-helpers.js"

afterEach(() => vi.unstubAllGlobals())

/** The key that reached the wire, or "rejected" with nothing sent. */
async function sentKey(id: "anthropic" | "openai", env: Env, options: Record<string, unknown> = {}) {
  let sent: string | undefined
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>
    sent = headers["x-api-key"] ?? headers["Authorization"]?.replace("Bearer ", "") ?? "none"
    return json({ content: [{ type: "text", text: "o" }], choices: [{ message: { content: "o" } }] })
  })
  const { settings } = resolveSettings({}, { provider: id, model: "m1", ...options })
  await createProvider(id, settings, env)!
    .rewrite(request())
    .catch(() => {})
  return sent ?? "rejected"
}

const cases = [
  { id: "anthropic", own: "CLAUDISH_ANTHROPIC_KEY", vendor: "ANTHROPIC_API_KEY", url: "anthropicUrl", defaultUrl: "https://api.anthropic.com", keyless: "rejected" },
  { id: "openai", own: "CLAUDISH_OPENAI_KEY", vendor: "OPENAI_API_KEY", url: "openaiUrl", defaultUrl: "https://api.openai.com/v1", keyless: "none" },
] as const

describe.each(cases)("$id API key", ({ id, own, vendor, url, defaultUrl, keyless }) => {
  it("prefers the CLAUDISH_ variable over the vendor's", async () => {
    expect(await sentKey(id, { [own]: "own", [vendor]: "vendor" })).toBe("own")
    expect(await sentKey(id, { [vendor]: "vendor" })).toBe("vendor")
    expect(await sentKey(id, {})).toBe("rejected")
  })

  it("sends the vendor's variable only to the default URL", async () => {
    expect(await sentKey(id, { [vendor]: "vendor" }, { [url]: `${defaultUrl}/` })).toBe("vendor")
    expect(await sentKey(id, { [vendor]: SECRET }, { [url]: "http://proxy.test/v1" })).toBe(keyless)
    expect(await sentKey(id, { [vendor]: SECRET, [own]: "own" }, { [url]: "http://proxy.test/v1" })).toBe("own")
  })

  it("keeps the key out of the settings", () => {
    const state = resolveSettings({}, { provider: id, apiKey: SECRET, anthropicApiKey: SECRET, openaiKey: SECRET })
    expect(JSON.stringify(state)).not.toContain(SECRET)
  })
})

describe("createProvider", () => {
  it.each(["stub", "ollama", "anthropic", "openai", "codex"])("builds %s", (id) => {
    expect(createProvider(id, resolveSettings({}, {}).settings, {})?.id).toBe(id)
  })

  it("returns undefined for an unknown id", () => {
    expect(createProvider("gemini", resolveSettings({}, {}).settings, {})).toBeUndefined()
  })
})
