// The host swaps "solid-js" and "@opentui/*" for its own runtime copies only in .tsx/.jsx files.
// A plain .ts file under src/ that imports them at runtime gets this package's own Solid copy, and
// host-compiled components read those signals without subscribing (the chip/panel freeze). Keep
// those imports in .tsx files (see src/tui/model.tsx) or type-only.
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src")

const RUNTIME_MODULES = /^(solid-js(\/.*)?|@opentui\/.*)$/
const VALUE_FROM_IMPORT = /import\s+(?!type\s)[^"']*?\bfrom\s+["']([^"']+)["']/g
const SIDE_EFFECT_IMPORT = /^import\s+["']([^"']+)["']/gm
const DYNAMIC_IMPORT = /import\s*\(\s*["']([^"']+)["']/g

async function* plainTsFiles(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) yield* plainTsFiles(full)
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) yield full
  }
}

describe("the TUI runtime guard", () => {
  it("no plain .ts file under src/ imports solid-js or @opentui/* at runtime", async () => {
    const offenders: string[] = []
    for await (const file of plainTsFiles(src)) {
      const source = await readFile(file, "utf8")
      for (const pattern of [VALUE_FROM_IMPORT, SIDE_EFFECT_IMPORT, DYNAMIC_IMPORT]) {
        for (const match of source.matchAll(pattern)) {
          if (RUNTIME_MODULES.test(match[1] ?? "")) offenders.push(`${path.relative(src, file)} imports ${match[1]}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})
