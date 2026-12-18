// Runs the original claudish-to-english rewrite.sh against a local HTTP server that stands in for
// ollama, and records the /api/chat request body plus the label it prints for each case.
//
//   node scripts/capture-parity.mjs /path/to/claudish-to-english
//
// Needs bash, jq and curl. Writes test/fixtures/parity.json.
import { spawn } from "node:child_process"
import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const original = resolve(process.argv[2] ?? "")
const MODEL = "fixture-model"

const prose = (n) =>
  Array.from({ length: n }, (_, i) => `Step ${i + 1} finished: the build for the service passed and I wrote the report for you.`).join(" ")
const TEXT = `${prose(4)}\n\n\`\`\`ts\nconst answer = 42\n\`\`\`\n\nПерезапуск занял 3 секунды 🚀 and everything stayed green.`
const LONG_QUESTION = `${"Объясни, почему сборка падает 🧱 на CI, но не локально. ".repeat(20)}конец`
const PROMPT_FILE_TEXT = "Rewrite as a haiku.\nKeep names.\n\n"

const cases = [
  { name: "default", style: "", language: "", question: LONG_QUESTION },
  { name: "tldr", style: "tldr", language: "", question: "Did the deploy work?" },
  { name: "language-esperanto", style: "", language: "Esperanto", question: "Did the deploy work?" },
  { name: "5y-language", style: "5y", language: "Português do Brasil", question: "Did the deploy work?" },
  { name: "caveman-no-question", style: "caveman", language: "", question: undefined },
  { name: "prompt-file", style: "caveman", language: "Esperanto", question: "Did the deploy work?", promptFileText: PROMPT_FILE_TEXT },
]

function run(command, args, env, input) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] })
    let stdout = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.on("error", reject)
    child.on("close", () => resolveRun(stdout))
    child.stdin.end(input)
  })
}

const bodies = []
const server = createServer((request, response) => {
  let body = ""
  request.on("data", (chunk) => (body += chunk))
  request.on("end", () => {
    bodies.push({ url: request.url, body: JSON.parse(body) })
    response.setHeader("Content-Type", "application/json")
    response.end(JSON.stringify({ message: { role: "assistant", content: "REWRITE" }, done: true, done_reason: "stop" }))
  })
})
await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen))
const port = server.address().port

const scratch = await mkdtemp(join(tmpdir(), "claudish-parity-"))
const home = join(scratch, "home")
await mkdir(home)
const fixtures = []
for (const item of cases) {
  const dir = join(scratch, item.name)
  await mkdir(dir)
  const transcript = join(dir, "transcript.jsonl")
  await writeFile(
    transcript,
    item.question === undefined ? "" : `${JSON.stringify({ type: "user", message: { content: item.question } })}\n`,
  )
  const promptFile = join(dir, "prompt.txt")
  if (item.promptFileText !== undefined) await writeFile(promptFile, item.promptFileText)
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: dir,
    CLAUDISH_PROVIDER: "ollama",
    CLAUDISH_OLLAMA: `http://127.0.0.1:${port}`,
    CLAUDISH_MODEL: MODEL,
    CLAUDISH_LANG: item.language,
    CLAUDISH_STYLE: item.style,
    CLAUDISH_MIN_CHARS: "200",
    CLAUDISH_MODE: "append",
    ...(item.promptFileText === undefined ? {} : { CLAUDISH_PROMPT_FILE: promptFile }),
  }
  const payload = JSON.stringify({
    message_id: "m1",
    session_id: "s1",
    index: 0,
    final: true,
    delta: TEXT,
    transcript_path: transcript,
    cwd: dir,
  })
  const before = bodies.length
  const stdout = await run("bash", [join(original, "rewrite.sh")], env, payload)
  if (bodies.length !== before + 1) throw new Error(`${item.name}: expected one request, saw ${bodies.length - before}`)
  const displayContent = JSON.parse(stdout).hookSpecificOutput.displayContent
  const marker = "\n\n────────────────────────\n"
  const label = displayContent.slice(displayContent.indexOf(marker) + marker.length).split("\n\n")[0]
  fixtures.push({
    name: item.name,
    style: item.style,
    language: item.language,
    text: TEXT,
    ...(item.question === undefined ? {} : { question: item.question }),
    ...(item.promptFileText === undefined ? {} : { promptFileText: item.promptFileText }),
    model: MODEL,
    label,
    request: bodies[bodies.length - 1],
  })
}
server.close()
const out = new URL("../test/fixtures/parity.json", import.meta.url)
await writeFile(out, `${JSON.stringify(fixtures, null, 2)}\n`)
console.log(`wrote ${fixtures.length} fixtures to ${out.pathname}`)
