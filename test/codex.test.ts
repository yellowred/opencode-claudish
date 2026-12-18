import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CodexProvider, type CodexOptions, type CodexRun } from "../src/server/codex.js"
import { failure, request, SECRET } from "./provider-helpers.js"

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

/** Runner that records the call and writes `output` to the -o file. */
function fake(output: string | undefined = "out", exitCode = 0, stderrTail = "") {
  const runs: CodexRun[] = []
  const run = async (call: CodexRun) => {
    runs.push(call)
    if (output !== undefined) await writeFile(call.args[call.args.indexOf("-o") + 1]!, output)
    return { exitCode, stderrTail }
  }
  return { runs, run }
}

const provider = (extra: Partial<CodexOptions> = {}) => new CodexProvider({ effort: "", timeoutMs: 5000, ...extra })

const aborting = (run: CodexRun) =>
  new Promise<{ exitCode: null; stderrTail: string }>((resolve) =>
    run.signal.addEventListener("abort", () => resolve({ exitCode: null, stderrTail: "" }), { once: true }),
  )

describe("CodexProvider invocation", () => {
  it("runs codex exec reading the prompt from stdin, and removes its directory", async () => {
    const { runs, run } = fake()
    const result = await provider({ run }).rewrite({ ...request("the text"), model: "" })
    expect(result).toEqual({ text: "out" })
    const [call] = runs
    expect(call?.command).toBe("codex")
    expect(call?.args).toEqual([
      "exec",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "--ephemeral",
      "-C",
      call?.cwd,
      "-o",
      join(call!.cwd, "out.txt"),
      "-",
    ])
    expect(call?.stdin).toBe("sys\n\nthe text")
    expect(call?.args.join(" ")).not.toContain("the text")
    expect(call?.killGraceMs).toBe(2000)
    expect(await exists(call!.cwd)).toBe(false)
  })

  it("adds the model and the effort when set", async () => {
    const { runs, run } = fake()
    await provider({ run, effort: "low" }).rewrite(request())
    expect(runs[0]?.args.slice(7, 11)).toEqual(["-m", "m1", "-c", "model_reasoning_effort=low"])
  })

  it.each([
    [{ model: "--yolo" }, ""],
    [{ model: "m1" }, "low\"\nx=1"],
    [{ model: "m1" }, "High"],
  ])("refuses %j with effort %j before starting", async (override, effort) => {
    const { runs, run } = fake()
    const error = await failure(provider({ run, effort }).rewrite({ ...request(), ...override }))
    expect(error.kind).toBe("provider_error")
    expect(runs).toHaveLength(0)
  })
})

describe("CodexProvider failures", () => {
  it.each([
    ["ENOENT", "unreachable", "the codex CLI is not on the opencode server's PATH; install it or choose another provider"],
    ["EACCES", "provider_error", "cannot start the codex CLI: EACCES"],
  ])("maps spawn error %s", async (code, kind, message) => {
    let cwd = ""
    const run = async (call: CodexRun) => {
      cwd = call.cwd
      throw Object.assign(new Error("spawn failed"), { code })
    }
    const error = await failure(provider({ run }).rewrite(request()))
    expect([error.kind, error.userMessage]).toEqual([kind, message])
    expect(await exists(cwd)).toBe(false)
  })

  it("maps the timeout to timeout", async () => {
    const error = await failure(provider({ run: aborting, timeoutMs: 20 }).rewrite(request()))
    expect(error.kind).toBe("timeout")
    expect(error.userMessage).toContain("set codexEffort to low")
  })

  it("rethrows the caller's abort reason and removes its directory", async () => {
    const controller = new AbortController()
    let cwd = ""
    const run = (call: CodexRun) => {
      cwd = call.cwd
      queueMicrotask(() => controller.abort(new Error("superseded")))
      return aborting(call)
    }
    await expect(provider({ run }).rewrite(request("x", controller.signal))).rejects.toThrow("superseded")
    expect(await exists(cwd)).toBe(false)
  })

  it.each([
    ["boom\n", "codex error: boom"],
    ["", "codex error: codex exec failed with exit 3"],
  ])("maps a nonzero exit with stderr %j", async (stderr, message) => {
    const { run } = fake("ignored", 3, stderr)
    const error = await failure(provider({ run }).rewrite(request()))
    expect([error.kind, error.userMessage]).toEqual(["provider_error", message])
  })

  it.each([undefined, "", " \n"])("maps an output file of %j to empty", async (output) => {
    // `fake(undefined)` would take the parameter default, so the missing file gets its own runner.
    const run = output === undefined ? async () => ({ exitCode: 0, stderrTail: "" }) : fake(output).run
    const error = await failure(provider({ run }).rewrite(request()))
    expect(error.kind).toBe("empty")
    expect(error.userMessage).toBeUndefined()
  })
})

describe.skipIf(process.platform === "win32")("CodexProvider with a real process", () => {
  let dir = ""
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "claudish-codex-test-"))
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  })

  async function script(body: string): Promise<string> {
    const path = join(dir, "codex")
    await writeFile(path, `#!/bin/sh\n${body}\n`)
    await chmod(path, 0o755)
    return path
  }

  const findOutput = 'while [ "$1" != "-o" ]; do shift; done; out="$2"'

  it("feeds stdin, reads the -o file and scrubs the API keys from the environment", async () => {
    for (const name of ["CLAUDISH_ANTHROPIC_KEY", "ANTHROPIC_API_KEY", "CLAUDISH_OPENAI_KEY", "OPENAI_API_KEY"])
      vi.stubEnv(name, SECRET)
    vi.stubEnv("CLAUDISH_ANTHROPIC_URL", SECRET)
    vi.stubEnv("CLAUDISH_OPENAI_URL", SECRET)
    vi.stubEnv("CLAUDISH_TEST_KEPT", "kept")
    const command = await script(`${findOutput}\n{ cat; echo; env; } > "$out"`)
    const { text } = await provider({ command }).rewrite(request("the text"))
    expect(text.startsWith("sys\n\nthe text\n")).toBe(true)
    expect(text).toContain("CLAUDISH_TEST_KEPT=kept")
    expect(text).not.toContain(SECRET)
  })

  it("reports the tail of stderr on a nonzero exit", async () => {
    const command = await script('printf "%0500d" 0 >&2; echo "not logged in" >&2; exit 1')
    const error = await failure(provider({ command }).rewrite(request()))
    expect(error.kind).toBe("provider_error")
    expect(error.userMessage).toContain("not logged in")
    expect(error.userMessage!.length).toBeLessThanOrEqual("codex error: ".length + 400)
  })

  it("kills a process that ignores SIGTERM, with its children", async () => {
    const pids = join(dir, "pids")
    const command = await script(`trap '' TERM\nsleep 30 &\necho "$$ $!" > "${pids}"\nwait`)
    const started = Date.now()
    const error = await failure(provider({ command, timeoutMs: 500, killGraceMs: 100 }).rewrite(request()))
    expect(error.kind).toBe("timeout")
    expect(Date.now() - started).toBeLessThan(5000)
    for (const pid of (await readFile(pids, "utf8")).trim().split(" ")) {
      await vi.waitFor(() => expect(() => process.kill(Number(pid), 0)).toThrow())
    }
  })

  it("maps a missing command to unreachable", async () => {
    const error = await failure(provider({ command: join(dir, "absent") }).rewrite(request()))
    expect(error.kind).toBe("unreachable")
  })
})
