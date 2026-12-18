# opencode-claudish

An [OpenCode](https://opencode.ai) plugin that shows a plain-English rewrite of each assistant message in a side panel of the terminal UI. The transcript is never modified.

This is an OpenCode port of [gvzdv/claudish-to-english](https://github.com/gvzdv/claudish-to-english) (MIT), a Claude Code plugin that does the same for Claude Code. Credit for the idea and the original prompts goes there.

## Status

Phase 2, core rewrite. The plugin now ships an **Ollama provider** alongside the stub, with the original plugin's prompts, styles, language handling, custom prompt file, prose threshold and labels. The **stub is still the default provider**, so a fresh install makes no network calls until you opt in.

- **Styles** (`tldr`, `5y`, `caveman`) replace the base prompt; the default is a plain-language rewrite in the message's own language.
- **Language** appends "write the rewrite in <language>"; a **prompt file** replaces the whole prompt, language line included. In both cases the note that "I" is the assistant and "you" is the user is always appended, and the user's last question (first 800 characters) is passed as context.
- **Prose threshold** (`minChars`, default 200): answers with fewer non-space characters outside fenced code, counted in Unicode characters, are not rewritten. The panel shows them as skipped, and `/claudish retry` rewrites one anyway.
- A rewrite is discarded rather than shown when ollama reports `done_reason: "length"`, or when `prompt_eval_count` is far below what the input needs (ollama silently dropped part of the input beyond the model's context window).
- Changing the style, language or model re-runs the newest message of every session.

Still roadmap: other providers (anthropic, openai, codex), display modes, per-project language from settings files. `VERIFY.md` records what has been confirmed about the platform and what is still unknown.

### Switching to ollama

Set the provider and a model in the plugin options (ollama has no shipped default model):

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-claudish",
      "options": { "provider": "ollama", "model": "gemma4:26b-mlx" }
    }
  ]
}
```

or switch the model at runtime with `/claudish model <name>` (the provider itself is an option only). Pull the model first: `ollama pull <name>`.

### Options

| Option | Default | Notes |
| --- | --- | --- |
| `enabled` | `true` | |
| `provider` | `"stub"` | `"stub"` or `"ollama"` |
| `model` | `"stub"` for the stub; none for ollama | unset with ollama skips with a hint |
| `ollamaUrl` | `"http://localhost:11434"` | |
| `style` | `""` | `""`, `"tldr"`, `"5y"`, `"caveman"` |
| `language` | `""` | at most three words and 30 characters; empty keeps the message's language |
| `minChars` | `200` | prose threshold |
| `promptFile` | `""` | path to a file holding a replacement prompt; empty or unreadable falls back to the style or default prompt |
| `timeoutMs` | `45000` | per-rewrite limit |

`/claudish style|language|model` override the matching option at runtime; the bare form (`/claudish style`) clears the override. Each toast names the effective value and whether it comes from an override, the options or the default.

OpenCode has no hook that changes how a message is displayed, so the design is:

1. The server part subscribes to `session.step.ended` (plus the text, failure, delete, revert and interrupt events), collects the answer text, and runs a rewrite job per message.
2. Results are kept in plugin storage and served over a typed RPC (`opencode-claudish/rpc`).
3. The TUI part renders the latest rewrite in a `session.panel` contribution and refetches when the server part publishes `rewriteUpdated`.

## Layout

```
src/index.ts          server part: wires events, storage and RPC
src/rpc.ts            RPC contract (no server code)
src/protocol.ts       shared types and input/response parsers
src/core/             pure logic: prose gate, system prompt, labels
src/server/           event adapter, text sources, scheduler, provider seam + stub, ollama provider, store, service
src/tui.tsx           TUI part entry
src/tui/              panel, footer chip, /claudish command, RPC model
test/                 unit tests (vitest)
scripts/smoke-e2e.mjs end-to-end check against a private opencode server
scripts/probe-platform.mjs  runtime probes behind VERIFY.md
scripts/capture-parity.mjs  regenerates test/fixtures/parity.json from the original rewrite.sh
```

## Development

Node 20 or newer (the scripts were run on Node 22).

```bash
npm install
npm run typecheck
npm test
npm run smoke    # needs the `opencode` CLI on PATH
npm run probe    # optional; prints what the platform does as JSON
```

The smoke test starts `opencode serve` on a random port with temporary `XDG_*` directories and a temporary project, so it does not touch your OpenCode configuration or the background service. It loads this checkout by absolute path, sends one prompt to a local mock model, and checks that exactly one stub rewrite exists while the message history is unchanged.

## Using it from a local checkout

Add the checkout to `plugins` in a project's `opencode.json` (or your global config):

```jsonc
{
  "plugins": [
    "/absolute/path/to/opencode-claudish",
    // with options:
    // { "package": "/absolute/path/to/opencode-claudish", "options": { "enabled": true } }
  ]
}
```

In the TUI, `/claudish` opens the panel. `/claudish on`, `/claudish off` change the runtime override for `enabled`, `/claudish reset` clears every override, and `/claudish retry` re-runs a failed or skipped rewrite for the current session.

## Parity with the original

`test/fixtures/parity.json` holds the request bodies and labels that the original `rewrite.sh` produced against a local stand-in for ollama (default, `tldr`, language, `5y` with a language, `caveman` without a question, and a prompt file). `test/parity.test.ts` checks that this plugin builds the same prompts, bodies and labels, and sends the same bytes over HTTP. To regenerate: `node scripts/capture-parity.mjs /path/to/claudish-to-english` (needs bash, jq and curl).

## License

MIT. See `LICENSE`.
