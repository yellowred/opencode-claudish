#!/usr/bin/env node
// Runtime probes behind VERIFY.md. Starts a private `opencode serve` with two project directories
// (two locations), a mock OpenAI-compatible model and a probe plugin per location, then prints
// what the platform actually did as JSON. Nothing here touches the shared service or ~/.config.
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const { OpenCode } = await import("@opencode/client")
const { Rpc } = await import("@opencode/plugin/rpc")

const Probe = Rpc.define({
  id: "probe",
  methods: {
    report: { input: { type: "object" }, output: { type: "object" } },
    sleep: { input: { type: "object" }, output: { type: "object" } },
    abortGenerate: { input: { type: "object" }, output: { type: "object" } },
  },
  events: {},
})

let hangingClosed = false
const mock = http.createServer((request, response) => {
  let body = ""
  request.on("data", (chunk) => (body += chunk))
  request.on("end", () => {
    const parsed = JSON.parse(body || "{}")
    const text = JSON.stringify(parsed.messages ?? [])
    const chunk = (delta, finish) =>
      `data: ${JSON.stringify({ id: "m", object: "chat.completion.chunk", created: 0, model: "mock-1", choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}) })}\n\n`
    if (text.includes("HANG")) {
      request.on("close", () => (hangingClosed = true))
      return
    }
    if (parsed.stream !== true) {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ id: "m", object: "chat.completion", created: 0, model: "mock-1", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
      return
    }
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(chunk({ role: "assistant", content: "Partial answer so far. " }, null))
    const finish = () => {
      response.write(chunk({ content: "Rest of the answer." }, null))
      response.write(chunk({}, "stop"))
      response.end("data: [DONE]\n\n")
    }
    if (text.includes("SLOW")) {
      const timer = setTimeout(finish, 8000)
      request.on("close", () => clearTimeout(timer))
    } else finish()
  })
})
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve))
const mockPort = mock.address().port

const probePlugin = (label) => `import { Model, Plugin, Provider } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"

const Probe = Rpc.define({
  id: "probe",
  methods: {
    report: { input: { type: "object" }, output: { type: "object" } },
    sleep: { input: { type: "object" }, output: { type: "object" } },
    abortGenerate: { input: { type: "object" }, output: { type: "object" } },
  },
  events: {},
})

export default Plugin.define({
  id: "probe.shared",
  async setup(ctx) {
    const seen = []
    const setupInfo = {
      label: ${JSON.stringify(label)},
      location: ctx.location,
      hasSessionMessage: typeof ctx.session.message,
      sessionKeys: Object.keys(ctx.session).sort(),
      markerBefore: (await ctx.storage.get("marker")) ?? null,
    }
    await ctx.storage.set("marker", ${JSON.stringify(label)})
    const providerID = Provider.ID.make("mock")
    const models = [{ ...Model.Info.default(providerID, Model.ID.make("mock-1")), name: "Mock 1" }]
    await ctx.provider.transform((editor) => {
      editor.add({
        info: { ...Provider.Info.empty(providerID), name: "Mock", activation: "enabled", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "http://127.0.0.1:${mockPort}/v1" } },
        models,
      })
    })
    const abort = new AbortController()
    void (async () => {
      for await (const event of ctx.event.subscribe({
        signal: abort.signal,
        types: ["session.created", "session.forked", "session.step.started", "session.step.ended", "session.step.failed", "session.text.ended", "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted"],
      })) {
        const data = event.data ?? {}
        seen.push({ type: event.type, location: event.location ?? null, dataKeys: Object.keys(data).sort(), sessionID: data.sessionID, assistantMessageID: data.assistantMessageID, finish: data.finish, filesPresent: "files" in data, files: data.files, reason: data.reason, parentID: data.parentID })
      }
    })()
    const registration = await ctx.rpc.register(Probe, {
      report: async () => JSON.parse(JSON.stringify({ setupInfo, seen })),
      sleep: async (input) => {
        await new Promise((resolve) => setTimeout(resolve, input.ms))
        return { slept: input.ms }
      },
      abortGenerate: async () => {
        const controller = new AbortController()
        const started = Date.now()
        setTimeout(() => controller.abort(), 500)
        try {
          await ctx.experimental.generate.text({ prompt: "HANG", model: { providerID: "mock", id: "mock-1" } }, { signal: controller.signal })
          return { outcome: "resolved", ms: Date.now() - started }
        } catch (error) {
          return { outcome: "rejected", ms: Date.now() - started, error: String(error && error.message ? error.message : error).slice(0, 200) }
        }
      },
    })
    return async () => {
      abort.abort()
      await registration.dispose()
    }
  },
})
`

const base = await mkdtemp(path.join(tmpdir(), "claudish-probe-"))
const xdg = Object.fromEntries(["config", "data", "cache", "state"].map((name) => [`XDG_${name.toUpperCase()}_HOME`, path.join(base, name)]))
const projects = {}
for (const label of ["a", "b"]) {
  const dir = path.join(base, `project-${label}`)
  await mkdir(path.join(dir, ".opencode", "plugins", `probe-${label}`), { recursive: true })
  await symlink(path.join(root, "node_modules"), path.join(dir, "node_modules"))
  await writeFile(path.join(dir, ".opencode", "plugins", `probe-${label}`, "index.js"), probePlugin(label))
  projects[label] = dir
}

const port = 20000 + Math.floor(Math.random() * 20000)
const logs = []
const server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: projects.a, env: { ...process.env, ...xdg }, stdio: ["ignore", "pipe", "pipe"] })
server.stdout.on("data", (data) => logs.push(String(data)))
server.stderr.on("data", (data) => logs.push(String(data)))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (label, probe, timeoutMs = 60_000) => {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    const value = await probe().catch((error) => {
      lastError = error
      return undefined
    })
    if (value !== undefined) return value
    await sleep(300)
  }
  throw new Error(`timed out waiting for ${label}: ${String(lastError?.message ?? lastError)}`)
}

const result = {}
try {
  const password = await until("password", async () => /server password (\S+)/.exec(logs.join(""))?.[1])
  const client = OpenCode.make({ baseUrl: `http://127.0.0.1:${port}`, headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` } })
  const locations = { a: { directory: projects.a }, b: { directory: projects.b } }
  const probes = { a: client.rpc(Probe), b: client.rpc(Probe) }
  const report = (label) => probes[label].report({}, { location: locations[label] })
  await until("probe a", () => report("a"), 20_000)
  await until("probe b", () => report("b"))

  const longCall = probes.a.sleep({ ms: Number(process.env.PROBE_SLEEP_MS ?? 65_000) }, { location: locations.a }).then(
    (value) => ({ outcome: "resolved", value }),
    (error) => ({ outcome: "rejected", error: String(error?.message ?? error).slice(0, 200) }),
  )
  const t0 = Date.now()

  const model = { providerID: "mock", id: "mock-1" }
  const sessionB = await client.session.create({ location: locations.b, model })
  await client.session.prompt({ sessionID: sessionB.id, text: "Say something." })
  await client.experimental.session.wait({ sessionID: sessionB.id })
  await sleep(1000)

  const sessionA = await client.session.create({ location: locations.a, model })
  await client.session.prompt({ sessionID: sessionA.id, text: "SLOW please." })
  await sleep(2500)
  await client.session.interrupt({ sessionID: sessionA.id })
  await sleep(2500)

  const child = await client.session.create({ location: locations.a, model, parentID: sessionB.id }).catch((error) => ({ error: String(error?.message ?? error) }))
  const fork = await client.session.fork({ sessionID: sessionB.id }).catch((error) => ({ error: String(error?.message ?? error) }))
  await sleep(1000)

  const abortProbe = await probes.a.abortGenerate({}, { location: locations.a })
  await sleep(500)

  const [reportA, reportB] = await Promise.all([report("a"), report("b")])
  const pick = (info) => (info && !info.error ? { id: info.id, parentID: info.parentID ?? null, fork: info.fork ?? null } : info)
  result.setup = { a: reportA.setupInfo, b: reportB.setupInfo }
  result.sessions = { sessionA: sessionA.id, sessionB: sessionB.id, child: pick(child), fork: pick(fork) }
  result.eventsSeenByLocation = {
    a: reportA.seen.map(({ type, sessionID, assistantMessageID, finish, filesPresent, files, reason, parentID, location }) => ({ type, sessionID, assistantMessageID, finish, filesPresent, files, reason, parentID, eventLocation: location?.directory ?? location })),
    b: reportB.seen.map(({ type, sessionID, assistantMessageID, finish, filesPresent, files, reason, parentID, location }) => ({ type, sessionID, assistantMessageID, finish, filesPresent, files, reason, parentID, eventLocation: location?.directory ?? location })),
  }
  result.stepEndedKeys = reportB.seen.find((event) => event.type === "session.step.ended")?.dataKeys
  result.abortGenerate = { ...abortProbe, mockSawConnectionClose: hangingClosed }
  result.longRpc = { ...(await longCall), elapsedMs: Date.now() - t0 }
} catch (error) {
  result.error = String(error?.stack ?? error)
  result.serverTail = logs.join("").replace(/(server password )\S+/, "$1<redacted>").split("\n").slice(-30)
} finally {
  server.kill("SIGTERM")
  mock.close()
  await rm(base, { recursive: true, force: true })
}
console.log(JSON.stringify(result, null, 2))
