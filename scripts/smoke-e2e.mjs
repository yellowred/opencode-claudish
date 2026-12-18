#!/usr/bin/env node
// End-to-end smoke test, one scenario per rewrite provider.
//
// Each scenario starts a private `opencode serve` (never the background service) with XDG dirs and a
// project directory under a temp root, a local OpenAI-compatible mock model, and this plugin loaded
// by absolute path. It sends one prompt and asserts that exactly one rewrite appears for the
// assistant message while the stored message history stays untouched. No scenario calls a real API
// or the real codex CLI.
import { spawn } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const ANSWER =
  "The migration finished without errors. Three tables were rewritten and the old indexes were dropped afterwards."
const TIMEOUT_MS = 90_000
const SECRET = "test-secret"
const KEY_VARS = ["CLAUDISH_ANTHROPIC_KEY", "ANTHROPIC_API_KEY", "CLAUDISH_OPENAI_KEY", "OPENAI_API_KEY"]

const { OpenCode } = await import("@opencode/client")

let chatRequests = 0
/** Requests to the rewrite providers' routes, kept apart from the assistant model's. */
const rewriteRequests = []
const REWRITE_ROUTES = {
  "/rewrite/v1/chat/completions": {
    choices: [{ index: 0, message: { role: "assistant", content: "openai rewrite" }, finish_reason: "stop" }],
  },
  "/rewrite/v1/messages": { content: [{ type: "text", text: "anthropic rewrite" }], stop_reason: "end_turn" },
}
const mock = http.createServer((request, response) => {
  let body = ""
  request.on("data", (chunk) => (body += chunk))
  request.on("end", () => {
    if (REWRITE_ROUTES[request.url]) {
      rewriteRequests.push({ path: request.url, headers: request.headers, body: JSON.parse(body) })
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify(REWRITE_ROUTES[request.url]))
      return
    }
    if (!request.url?.endsWith("/chat/completions")) {
      response.writeHead(404).end()
      return
    }
    chatRequests++
    const stream = JSON.parse(body || "{}").stream === true
    const usage = { prompt_tokens: 5, completion_tokens: 12, total_tokens: 17 }
    if (!stream) {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        JSON.stringify({
          id: "mock-1",
          object: "chat.completion",
          created: 0,
          model: "mock-1",
          choices: [{ index: 0, message: { role: "assistant", content: ANSWER }, finish_reason: "stop" }],
          usage,
        }),
      )
      return
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
    const chunk = (delta, finish) =>
      `data: ${JSON.stringify({
        id: "mock-1",
        object: "chat.completion.chunk",
        created: 0,
        model: "mock-1",
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(finish ? { usage } : {}),
      })}\n\n`
    response.write(chunk({ role: "assistant", content: ANSWER }, null))
    response.write(chunk({}, "stop"))
    response.end("data: [DONE]\n\n")
  })
})
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve))
const mockPort = mock.address().port

const shared = await mkdtemp(path.join(tmpdir(), "claudish-smoke-"))
await symlink(path.join(root, "node_modules"), path.join(shared, "node_modules"))

// The contract is TypeScript; transpile it next to the symlinked node_modules so its bare imports resolve.
const compiled = await build({
  entryPoints: [path.join(root, "src", "rpc.ts")],
  bundle: true,
  packages: "external",
  format: "esm",
  platform: "node",
  write: false,
})
const contractFile = path.join(shared, "claudish-rpc.mjs")
await writeFile(contractFile, compiled.outputFiles[0].text)
const { Claudish } = await import(contractFile)

// A stand-in `codex` CLI, first on the server's PATH, that records how it was called.
const fakeBin = path.join(shared, "bin")
await mkdir(fakeBin)
await writeFile(
  path.join(fakeBin, "codex"),
  `#!/bin/sh
printf '%s\\n' "$@" > "${shared}/codex-argv"
env > "${shared}/codex-env"
cat > "${shared}/codex-stdin"
while [ "$1" != "-o" ]; do shift; done
printf 'codex rewrite' > "$2"
`,
)
await chmod(path.join(fakeBin, "codex"), 0o755)

const assert = (condition, message) => {
  if (!condition) throw new Error(message)
}

const routed = (route) => rewriteRequests.filter((request) => request.path === route)

const SCENARIOS = [
  {
    provider: "stub",
    model: "stub",
    options: {},
    text: (text) => text.startsWith("[stub rewrite] The migration finished"),
  },
  {
    provider: "openai",
    model: "smoke-model",
    options: { openaiUrl: `http://127.0.0.1:${mockPort}/rewrite/v1`, model: "smoke-model" },
    text: (text) => text === "openai rewrite",
    verify: () => {
      const [request, ...rest] = routed("/rewrite/v1/chat/completions")
      assert(request && rest.length === 0, "expected exactly one chat/completions rewrite request")
      assert(request.headers.authorization === undefined, "the keyless request carried an Authorization header")
      assert(request.body.model === "smoke-model" && !("reasoning_effort" in request.body), "unexpected openai body")
    },
  },
  {
    provider: "anthropic",
    model: "claude-haiku-5-5",
    options: { anthropicUrl: `http://127.0.0.1:${mockPort}/rewrite` },
    env: { CLAUDISH_ANTHROPIC_KEY: SECRET },
    text: (text) => text === "anthropic rewrite",
    verify: () => {
      const [request, ...rest] = routed("/rewrite/v1/messages")
      assert(request && rest.length === 0, "expected exactly one messages rewrite request")
      assert(request.headers["x-api-key"] === SECRET, "x-api-key did not arrive")
      assert(request.headers["anthropic-version"] === "2023-06-01", "anthropic-version did not arrive")
      assert(request.body.model === "claude-haiku-5-5" && request.body.max_tokens === 4096, "unexpected anthropic body")
    },
  },
  {
    provider: "codex",
    model: "",
    options: {},
    env: {
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
      CLAUDISH_ANTHROPIC_KEY: SECRET,
      CLAUDISH_OPENAI_KEY: SECRET,
    },
    text: (text) => text === "codex rewrite",
    verify: async () => {
      const recorded = (name) => readFile(path.join(shared, `codex-${name}`), "utf8")
      const argv = (await recorded("argv")).trimEnd().split("\n")
      assert(argv[0] === "exec" && argv.includes("--ephemeral") && argv.at(-1) === "-", `unexpected codex argv: ${argv}`)
      assert(!argv.includes("-m") && !argv.includes("-c"), `unexpected codex model or effort: ${argv}`)
      assert((await recorded("stdin")).endsWith(ANSWER), "the message did not arrive on codex stdin")
      assert(!argv.join(" ").includes(ANSWER), "the message is in the codex argument list")
      assert(!(await recorded("env")).includes(SECRET), "an API key reached the codex environment")
    },
  },
]

async function runScenario(scenario) {
  const base = await mkdtemp(path.join(shared, `${scenario.provider}-`))
  const project = path.join(base, "project")
  const xdg = Object.fromEntries(
    ["config", "data", "cache", "state"].map((name) => [`XDG_${name.toUpperCase()}_HOME`, path.join(base, name)]),
  )
  await mkdir(path.join(project, ".opencode", "plugins", "mock-provider"), { recursive: true })
  await symlink(path.join(root, "node_modules"), path.join(project, "node_modules"))
  await writeFile(
    path.join(project, "opencode.json"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        plugins: [{ package: root, options: { minChars: 0, provider: scenario.provider, ...scenario.options } }],
      },
      null,
      2,
    ),
  )
  await writeFile(
    path.join(project, ".opencode", "plugins", "mock-provider", "index.ts"),
    `import { Model, Plugin, Provider } from "@opencode/plugin"

export default Plugin.define({
  id: "smoke.mock-provider",
  async setup(ctx) {
    const providerID = Provider.ID.make("mock")
    const models = [{ ...Model.Info.default(providerID, Model.ID.make("mock-1")), name: "Mock 1" }]
    await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: "Mock",
          activation: "enabled",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "http://127.0.0.1:${mockPort}/v1" },
        },
        models,
      })
    })
  },
})
`,
  )

  const inherited = { ...process.env }
  for (const name of KEY_VARS) delete inherited[name]
  const serverPort = 20000 + Math.floor(Math.random() * 20000)
  const logs = []
  const server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(serverPort)], {
    cwd: project,
    env: { ...inherited, ...scenario.env, ...xdg },
    stdio: ["ignore", "pipe", "pipe"],
  })
  server.stdout.on("data", (data) => logs.push(String(data)))
  server.stderr.on("data", (data) => logs.push(String(data)))

  async function cleanup() {
    server.kill("SIGTERM")
    await rm(base, { recursive: true, force: true })
  }

  async function fail(message) {
    console.error(`SMOKE FAILED (${scenario.provider}): ${message}`)
    console.error("--- server output (tail) ---")
    console.error(logs.join("").replace(/(server password )\S+/, "$1<redacted>").split("\n").slice(-40).join("\n"))
    await cleanup()
    return false
  }

  const deadline = Date.now() + TIMEOUT_MS
  const until = async (label, probe) => {
    while (Date.now() < deadline) {
      const value = await probe().catch(() => undefined)
      if (value !== undefined) return value
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    throw new Error(`timed out waiting for ${label}`)
  }

  try {
    // `opencode serve` generates a password at startup and logs it; credentials come from that line only.
    const password = await until("the server password", async () => /server password (\S+)/.exec(logs.join(""))?.[1])
    const client = OpenCode.make({
      baseUrl: `http://127.0.0.1:${serverPort}`,
      headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
    })
    const location = { directory: project }
    await until("the server", async () => (await client.server.info(), true))

    const claudish = client.rpc(Claudish)
    await until("the claudish RPC", async () => {
      const state = await claudish.getState({}, { location })
      return state.settings.enabled ? state : undefined
    })

    const updates = []
    const stopEvents = claudish.events.on("rewriteUpdated", (event) => updates.push(event.data), { location })

    const session = await client.session.create({
      location,
      model: { providerID: "mock", id: "mock-1" },
    })
    const sessionID = session.id
    await client.session.prompt({ sessionID, text: "Summarize the migration." })
    await client.experimental.session.wait({ sessionID })

    const listMessages = async () => {
      const result = await client.message.list({ sessionID })
      return Array.isArray(result) ? result : (result.data ?? result.items ?? [])
    }
    const before = await listMessages()
    const assistants = before.filter((message) => message.type === "assistant")
    if (assistants.length !== 1) throw new Error(`expected 1 assistant message, found ${assistants.length}`)
    const assistantID = assistants[0].id

    const ready = await until("a ready rewrite", async () => {
      const view = await claudish.getRewrite({ sessionID }, { location })
      if (view.status === "failed" || view.status === "skipped") throw new Error(`rewrite ${view.status}: ${view.reason}`)
      return view.status === "ready" ? view : undefined
    })
    await new Promise((resolve) => setTimeout(resolve, 2000))
    stopEvents()

    assert(ready.messageID === assistantID, `rewrite is for ${ready.messageID}, assistant message is ${assistantID}`)
    assert(scenario.text(ready.text), `unexpected rewrite text: ${ready.text}`)
    assert(ready.label === "💬 In plain **language**:", `unexpected label: ${ready.label}`)
    assert(ready.provider === scenario.provider, `unexpected provider: ${ready.provider}`)
    assert(ready.model === scenario.model, `unexpected model: ${ready.model}`)
    const state = await claudish.getState({}, { location })
    assert(
      state.settings.provider === scenario.provider && state.settings.model === scenario.model,
      `unexpected state: ${JSON.stringify(state.settings)}`,
    )
    assert(!JSON.stringify([state, updates, ready]).includes(SECRET), "a secret appeared in state or events")
    assert(!logs.join("").includes(SECRET), "a secret appeared in the server output")
    const mine = updates.filter((event) => event.sessionID === sessionID)
    const count = (status) => mine.filter((event) => event.status === status).length
    assert(count("pending") === 1 && count("ready") === 1, `expected one pending and one ready update, got ${JSON.stringify(mine)}`)
    assert(mine.every((event) => event.messageID === assistantID), "an update named another message")

    const after = await listMessages()
    assert(JSON.stringify(after) === JSON.stringify(before), "message history changed after the rewrite")
    assert(!JSON.stringify(after).includes(ready.text), "rewrite text leaked into the transcript")
    await scenario.verify?.()

    console.log(
      `SMOKE PASSED (${scenario.provider}): one rewrite for ${assistantID}; ${count("pending")} pending + ${count("ready")} ready updates; ` +
        `history unchanged (${after.length} messages); mock model saw ${chatRequests} request(s)`,
    )
    await cleanup()
    return true
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
}

let failed = 0
for (const scenario of SCENARIOS) {
  chatRequests = 0
  if (!(await runScenario(scenario))) failed++
}
mock.close()
await rm(shared, { recursive: true, force: true })
console.log(`SMOKE: ${SCENARIOS.length - failed}/${SCENARIOS.length} scenarios passed`)
process.exit(failed === 0 ? 0 : 1)
