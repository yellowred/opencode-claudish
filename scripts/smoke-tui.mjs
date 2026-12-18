#!/usr/bin/env node
// Real-TUI smoke test (VERIFY.md "TUI" section).
//
// Drives the claudish TUI part inside a real `opencode --standalone` client running in a
// detached tmux session (never on the user's screen), against a local OpenAI-compatible mock
// model. Scenario A checks the rewrite panel, the footer chip, the on/off toggles and where
// typing lands while the panel is open. Scenario B checks that one failure toast is shown
// when the rewrite provider is unreachable and that further failures stay quiet.
//
// Each scenario runs with isolated XDG dirs and its own project, so nothing touches the
// user's OpenCode configuration, the background service, or stored sessions.
//
// Needs tmux and the opencode CLI on PATH. KEEP=1 keeps the tmux sessions and temp roots
// for inspection after a failure.
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const ANSWER =
  "The migration finished without errors. Three tables were rewritten and the old indexes were dropped afterwards."
const KEEP = process.env.KEEP === "1"

const opencodeBin = execFileSync("which", ["opencode"], { encoding: "utf8" }).trim()
execFileSync("tmux", ["-V"], { stdio: "ignore" })

// --- mock model ---------------------------------------------------------------

const mock = http.createServer((request, response) => {
  let body = ""
  request.on("data", (chunk) => (body += chunk))
  request.on("end", () => {
    if (!request.url?.endsWith("/chat/completions")) {
      response.writeHead(404).end()
      return
    }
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

// --- tmux driver ---------------------------------------------------------------

const tmux = (args) => execFileSync("tmux", args, { encoding: "utf8" })

class Tui {
  constructor(name) {
    this.name = name
  }

  capture() {
    return tmux(["capture-pane", "-t", this.name, "-p"])
  }

  type(text) {
    tmux(["send-keys", "-t", this.name, "-l", "--", text])
  }

  key(...keys) {
    tmux(["send-keys", "-t", this.name, ...keys])
  }

  async waitFor(label, predicate, timeoutMs = 30_000, intervalMs = 300) {
    const deadline = Date.now() + timeoutMs
    let last = ""
    while (Date.now() < deadline) {
      last = this.capture()
      const result = predicate(last)
      if (result) return { capture: last, result }
      await sleep(intervalMs)
    }
    const error = new Error(`timed out waiting for ${label} in tmux session ${this.name}`)
    error.capture = last
    throw error
  }

  /** Waits until the pane stops changing: the TUI has finished booting. */
  async settle(timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs
    let previous = ""
    while (Date.now() < deadline) {
      await sleep(1_200)
      const current = this.capture()
      const nonEmpty = current.split("\n").filter((line) => line.trim() !== "").length
      if (current === previous && nonEmpty >= 3) return current
      previous = current
    }
    const error = new Error(`the TUI never settled in tmux session ${this.name}`)
    error.capture = previous
    throw error
  }

  close() {
    try {
      tmux(["kill-session", "-t", this.name])
    } catch {
      // already gone
    }
  }
}

async function startTui(name, base, project) {
  const launcher = path.join(base, "launcher.sh")
  const xdg = Object.fromEntries(["config", "data", "cache", "state"].map((n) => [`XDG_${n.toUpperCase()}_HOME`, path.join(base, n)]))
  await writeFile(
    launcher,
    [
      "#!/bin/sh",
      ...Object.entries(xdg).map(([key, value]) => `export ${key}='${value}'`),
      `cd '${project}'`,
      `exec '${opencodeBin}' --standalone`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  )
  tmux(["new-session", "-d", "-s", name, "-x", "220", "-y", "55", `sh '${launcher}'`])
  tmux(["set-option", "-t", name, "remain-on-exit", "on"])
  return new Tui(name)
}

// --- project setup ---------------------------------------------------------------

async function setupProject(pluginOptions) {
  const base = await mkdtemp(path.join(tmpdir(), "claudish-tui-"))
  const project = path.join(base, "project")
  await mkdir(path.join(project, ".opencode", "plugins", "mock-provider"), { recursive: true })
  for (const name of ["config", "data", "cache", "state"]) await mkdir(path.join(base, name), { recursive: true })
  await symlink(path.join(root, "node_modules"), path.join(project, "node_modules"))
  await writeFile(
    path.join(project, "opencode.json"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        model: "mock/mock-1",
        plugins: [{ package: root, options: pluginOptions }],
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
  return { base, project }
}

// --- checks ----------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const occurrences = (haystack, needle) => haystack.split(needle).length - 1

let failures = 0
const check = (name, ok, detail) => {
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`)
  if (!ok) failures++
}

async function sendPrompt(tui, text) {
  tui.type(text)
  tui.key("Enter")
  await tui.waitFor(`the answer to "${text}"`, (capture) => capture.includes("The migration finished"), 30_000)
}

async function runClaudish(tui, argument) {
  tui.type(argument === "" ? "/claudish" : `/claudish ${argument}`)
  tui.key("Enter")
}

async function scenarioA() {
  console.log("\n=== Scenario A: stub provider — panel, chip, toggles, focus ===")
  const { base, project } = await setupProject({ minChars: 0 })
  const tui = await startTui(`claudish-tui-a-${process.pid}`, base, project)
  try {
    await tui.settle()
    check("A1 the TUI boots", true)
    // The chip must resolve from "claudish: …" to the fetched state without any navigation:
    // a remount would hide a broken subscription (the two-Solid-copies bug).
    await tui.waitFor(
      "the chip to resolve on the home route",
      (capture) => capture.includes("claudish: on") && !capture.includes("claudish: …"),
      15_000,
    )
    check("A1a the chip resolves to claudish: on on the home route, without navigation", true)

    await sendPrompt(tui, "Summarize the migration.")
    check("A2 the mock answer renders", true)
    await sleep(2_000) // the stub rewrite lands right after the step ends

    if (process.env.INSPECT) {
      console.log(`INSPECT: tmux session ${tui.name} is parked; drive it by hand. Temp root: ${base}`)
      await new Promise(() => {})
    }

    await runClaudish(tui, "off")
    await tui.waitFor(
      "the chip to show off",
      (capture) => capture.includes("claudish: off") && !capture.includes("claudish: on"),
      10_000,
    )
    check("A3 /claudish off turns the chip to claudish: off without remounting", true)

    await runClaudish(tui, "on")
    await tui.waitFor(
      "the chip to show on",
      (capture) => capture.includes("claudish: on") && !capture.includes("claudish: off"),
      10_000,
    )
    check("A4 /claudish on turns the chip back to claudish: on without remounting", true)

    await runClaudish(tui, "panel")
    const { capture: panel } = await tui.waitFor(
      "the rewrite panel with the resolved rewrite",
      (capture) =>
        capture.includes("plain-English rewrite") && capture.includes("[stub rewrite]") ? capture : undefined,
      10_000,
    )
    check("A5 /claudish panel opens the side panel", true)
    check("A6 the panel shows the stub rewrite", panel.includes("[stub rewrite]"))
    check("A7 the panel shows the label", panel.includes("In plain"))
    check("A8 the panel names the stub provider", /\bstub\b/.test(panel))

    // Focus probe (VERIFY.md): the panel owns input while open; ctrl+x left (pane.focus.left)
    // returns focus to the session pane.
    const before = tui.capture()
    tui.type("ZZQ")
    await sleep(800)
    const whileOpen = tui.capture()
    const swallowed = !before.includes("ZZQ") && !whileOpen.includes("ZZQ")
    check(
      "A9 while the panel is open, typing does not reach the composer (the panel owns input)",
      swallowed,
      swallowed ? undefined : "typed text landed in the composer",
    )
    tui.key("C-x")
    await sleep(300)
    tui.key("Left")
    await sleep(500)
    tui.type("ZZQ")
    await sleep(800)
    const refocused = tui.capture()
    check("A10 pane.focus.left (ctrl+x left) returns focus to the composer", refocused.includes("ZZQ"))
    if (refocused.includes("ZZQ")) tui.key("BSpace", "BSpace", "BSpace")

    // The open panel must refetch when the server publishes a new rewrite: change the style
    // and wait for the TL;DR label to replace the plain-language one without reopening the panel.
    await runClaudish(tui, "style tldr")
    await tui.waitFor(
      "the open panel to refresh to the TL;DR rewrite",
      (capture) =>
        capture.includes("plain-English rewrite") && capture.includes("TL;DR") && !capture.includes("In plain"),
      10_000,
    )
    check("A11 the open panel refreshes when the style change reschedules the rewrite", true)
  } catch (error) {
    failures++
    console.error(`scenario A aborted: ${error.message}`)
    if (error.capture) console.error(`--- last capture ---\n${error.capture}\n--- end capture ---`)
  } finally {
    if (KEEP) console.log(`KEEP: tmux session ${tui.name}, temp root ${base}`)
    else {
      tui.close()
      await rm(base, { recursive: true, force: true })
    }
  }
}

async function scenarioB() {
  console.log("\n=== Scenario B: unreachable ollama — one failure toast, then quiet ===")
  const { base, project } = await setupProject({
    provider: "ollama",
    model: "zz9:1b",
    ollamaUrl: "http://127.0.0.1:9",
    minChars: 0,
  })
  const tui = await startTui(`claudish-tui-b-${process.pid}`, base, project)
  try {
    await tui.settle()
    check("B1 the TUI boots", true)

    await sendPrompt(tui, "First question.")
    check("B2 the mock answer renders", true)

    const { capture: toast } = await tui.waitFor(
      "the failure toast",
      (capture) => (capture.includes("Rewrites are failing") ? capture : undefined),
      20_000,
    )
    check("B3 one failure toast appears", true)
    check("B3a the toast names the provider", toast.includes("ollama"))

    await tui.waitFor("the toast to dismiss", (capture) => !capture.includes("Rewrites are failing"), 25_000)
    check("B4 the toast dismisses itself", true)

    tui.type("Second question.")
    tui.key("Enter")
    await tui.waitFor(
      "the second answer",
      (capture) => occurrences(capture, "The migration finished") >= 2,
      30_000,
    )
    check("B5 the second mock answer renders", true)

    let again = false
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      if (tui.capture().includes("Rewrites are failing")) {
        again = true
        break
      }
      await sleep(400)
    }
    check("B6 no second toast for the same failure", !again)

    await runClaudish(tui, "panel")
    const { capture: panel } = await tui.waitFor(
      "the failure detail in the panel",
      (capture) => (capture.includes("Rewrite failed:") ? capture : undefined),
      10_000,
    )
    check("B7 the panel keeps the failure detail", true)
    check("B7a the detail mentions ollama", panel.includes("ollama"))
  } catch (error) {
    failures++
    console.error(`scenario B aborted: ${error.message}`)
    if (error.capture) console.error(`--- last capture ---\n${error.capture}\n--- end capture ---`)
  } finally {
    if (KEEP) console.log(`KEEP: tmux session ${tui.name}, temp root ${base}`)
    else {
      tui.close()
      await rm(base, { recursive: true, force: true })
    }
  }
}

await scenarioA()
await scenarioB()
mock.close()

if (failures > 0) {
  console.error(`\nTUI SMOKE FAILED: ${failures} failed check(s)`)
  process.exit(1)
}
console.log("\nTUI SMOKE PASSED")
