# opencode-claudish

An [OpenCode](https://opencode.ai) plugin that shows a plain-English rewrite of each assistant message in a side panel of the terminal UI. The transcript is never modified.

This is an OpenCode port of [gvzdv/claudish-to-english](https://github.com/gvzdv/claudish-to-english) (MIT), a Claude Code plugin that does the same for Claude Code. Credit for the idea and the original prompts goes there.

## Status

Phase 1, platform validation. The plugin works end to end with a **stub provider**: each finished assistant answer gets a deterministic placeholder rewrite (`[stub rewrite] <first words>`) that appears in the panel. Real providers (an Ollama provider first), prompt design, settings beyond `enabled`, and the rest of the original plugin's features are roadmap. `VERIFY.md` records what has been confirmed about the platform and what is still unknown.

OpenCode has no hook that changes how a message is displayed, so the design is:

1. The server part subscribes to `session.step.ended` (plus the text, failure, delete, revert and interrupt events), collects the answer text, and runs a rewrite job per message.
2. Results are kept in plugin storage and served over a typed RPC (`opencode-claudish/rpc`).
3. The TUI part renders the latest rewrite in a `session.panel` contribution and refetches when the server part publishes `rewriteUpdated`.

## Layout

```
src/index.ts          server part: wires events, storage and RPC
src/rpc.ts            RPC contract (no server code)
src/protocol.ts       shared types and input/response parsers
src/server/           event adapter, text sources, scheduler, provider seam + stub, store, service
src/tui.tsx           TUI part entry
src/tui/              panel, footer chip, /claudish command, RPC model
test/                 unit tests (vitest)
scripts/smoke-e2e.mjs end-to-end check against a private opencode server
scripts/probe-platform.mjs  runtime probes behind VERIFY.md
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

In the TUI, `/claudish` opens the panel. `/claudish on`, `/claudish off` and `/claudish reset` change the runtime override for `enabled`, and `/claudish retry` re-runs a failed or skipped rewrite for the current session.

## License

MIT. See `LICENSE`.
