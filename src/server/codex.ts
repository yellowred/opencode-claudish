import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ProviderError, type RewriteProvider, type RewriteRequest, type RewriteResult } from "./provider.js"

export interface CodexRun {
  command: string
  args: string[]
  stdin: string
  cwd: string
  /** Aborting it stops the process. */
  signal: AbortSignal
  /** Time between SIGTERM and SIGKILL. */
  killGraceMs: number
}

export interface CodexExit {
  exitCode: number | null
  stderrTail: string
}

/** Settles once the process has closed; rejects when it could not be started. */
export type CodexRunner = (run: CodexRun) => Promise<CodexExit>

export interface CodexOptions {
  /** Empty keeps the CLI's configured reasoning effort. */
  effort: string
  timeoutMs: number
  command?: string
  killGraceMs?: number
  run?: CodexRunner
}

const STDERR_TAIL = 400
const KILL_GRACE_MS = 2000

/** The rewrite must not hand these keys to the CLI, which authenticates with its own login. */
const SCRUBBED_ENV = [
  "CLAUDISH_ANTHROPIC_KEY",
  "CLAUDISH_ANTHROPIC_URL",
  "ANTHROPIC_API_KEY",
  "CLAUDISH_OPENAI_KEY",
  "CLAUDISH_OPENAI_URL",
  "OPENAI_API_KEY",
]

export const spawnCodex: CodexRunner = ({ command, args, stdin, cwd, signal, killGraceMs }) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const env = { ...process.env }
    for (const name of SCRUBBED_ENV) delete env[name]
    // A process group of its own, so that the CLI's children are stopped with it.
    const group = process.platform !== "win32"
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "ignore", "pipe"], detached: group })

    let stderrTail = ""
    child.stderr?.setEncoding("utf8")
    child.stderr?.on("data", (chunk: string) => (stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL)))

    const kill = (name: "SIGTERM" | "SIGKILL") => {
      if (!group || child.pid === undefined) return void child.kill(name)
      try {
        process.kill(-child.pid, name)
      } catch {
        // The group has already exited.
      }
    }
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      kill("SIGTERM")
      killTimer = setTimeout(() => {
        kill("SIGKILL")
        // A descendant that left the group would otherwise hold the pipe open and delay "close" indefinitely.
        child.stderr?.destroy()
      }, killGraceMs)
    }
    signal.addEventListener("abort", stop, { once: true })

    let failure: Error | undefined
    child.on("error", (error) => (failure = error))
    child.on("close", (exitCode) => {
      clearTimeout(killTimer)
      signal.removeEventListener("abort", stop)
      if (failure) reject(failure)
      else resolve({ exitCode, stderrTail })
    })
    // The CLI may exit before reading its input; the exit code reports that failure.
    child.stdin?.on("error", () => {})
    child.stdin?.end(stdin)
  })

function refused(message: string): ProviderError {
  return new ProviderError("provider_error", message, message)
}

export class CodexProvider implements RewriteProvider {
  readonly id = "codex"
  constructor(private readonly options: CodexOptions) {}

  async rewrite(request: RewriteRequest): Promise<RewriteResult> {
    const { effort, timeoutMs, command = "codex", killGraceMs = KILL_GRACE_MS, run = spawnCodex } = this.options
    const { model } = request
    if (model.startsWith("-")) throw refused('the codex model name must not start with "-"')
    if (!/^[a-z]*$/.test(effort)) throw refused("the codexEffort option must be lowercase letters only")
    request.signal.throwIfAborted()

    const dir = await mkdtemp(join(tmpdir(), "claudish-codex-"))
    try {
      const output = join(dir, "out.txt")
      const args = ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "-C", dir]
      if (model !== "") args.push("-m", model)
      // `-c` is deprecated in current CLIs, but `codex exec` has no dedicated effort flag.
      if (effort !== "") args.push("-c", `model_reasoning_effort=${effort}`)
      // "-" reads the prompt from stdin, which keeps the message out of the process argument list.
      args.push("-o", output, "-")

      const timeout = AbortSignal.timeout(timeoutMs)
      const timedOut = () => {
        const seconds = Math.round(timeoutMs / 1000)
        return new ProviderError(
          "timeout",
          `codex did not finish within ${timeoutMs} ms`,
          `the rewrite timed out after ${seconds}s; raise the timeoutMs option or set codexEffort to low`,
        )
      }
      let exit: CodexExit
      try {
        exit = await run({
          command,
          args,
          stdin: `${request.system}\n\n${request.text}`,
          cwd: dir,
          signal: AbortSignal.any([request.signal, timeout]),
          killGraceMs,
        })
      } catch (error) {
        request.signal.throwIfAborted()
        if (timeout.aborted) throw timedOut()
        const code = (error as { code?: unknown }).code
        if (code === "ENOENT") {
          const message = "the codex CLI is not on the opencode server's PATH; install it or choose another provider"
          throw new ProviderError("unreachable", message, message)
        }
        throw refused(`cannot start the codex CLI: ${typeof code === "string" ? code : String(error)}`)
      }
      request.signal.throwIfAborted()
      if (timeout.aborted) throw timedOut()
      if (exit.exitCode !== 0) {
        const detail = exit.stderrTail.trim() || `codex exec failed with exit ${exit.exitCode ?? "signal"}`
        throw refused(`codex error: ${detail}`)
      }
      const text = await readFile(output, "utf8").catch(() => "")
      if (text.trim() === "") throw new ProviderError("empty", "codex wrote no rewrite")
      return { text }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}
