# Platform checklist (phases 1 to 3 and the cloud providers)

Evidence labels:

- **RUNTIME-CONFIRMED**: observed against a real `opencode serve` (host v2.4.6) with `scripts/probe-platform.mjs` or `scripts/smoke-e2e.mjs`, run on Node 22.
- **CODE-INSPECTED**: read from `@opencode/plugin@2.6.3` and `@opencode/client@2.6.3` type declarations, or from the published docs.
- **UNKNOWN**: not established here; the exact manual step follows.

The probe starts two project directories (two locations) in one private server, each loading the same probe plugin id, and records what each instance sees. Re-run it with `npm run probe` (`PROBE_SLEEP_MS=1000` shortens the RPC duration probe).

## Events and storage across locations

**Does a per-location plugin instance receive events from all locations, or only its own?** RUNTIME-CONFIRMED: all locations. The instance loaded for project A received `session.created`, `session.step.*` and `session.text.ended` for a session created in project B, and the reverse. The docs say the same: `ctx.location` is "not the location of every session it can access or event it receives".

- Events carry `event.location.directory`, which equals `ctx.location.directory` character for character (no `/private` prefix on macOS).
- Some event types carry no location at all: `session.execution.started|succeeded|interrupted` and `session.forked`.
- Consequence for this plugin: without a filter, every location's instance would rewrite every message. `Service.handleEvent` ignores events stamped with another directory and still handles unstamped ones (`session.deleted`, `session.revert.committed`, `session.execution.interrupted` do the cheap cleanup only).

**Is `ctx.storage` scoped per location or global?** RUNTIME-CONFIRMED: global per plugin id. Instance B (different location, different project id) read a marker that instance A had written. The docs say "scoped to the plugin".

- Keys `rewrite/<sessionID>/<messageID>` and `session/<sessionID>/latest` are safe because session ids are unique.
- The `overrides` key is shared by every location. Each instance caches it at setup, so an override set through one location's RPC reaches another location's instance only after its next restart. Phase 3 re-reads the key; see "Override propagation" below.

## Step events

**Does `session.step.ended` fire exactly once per assistant message?** RUNTIME-CONFIRMED for single-step turns (one `step.started`, one `text.ended`, one `step.ended` per assistant message, in both projects). Multi-step turns with tool calls are answered under "Phase 3 probe results" below.

**Does its payload include a `files` field, and is it populated?** CODE-INSPECTED: `files?: RelativePath[]` is optional on both `session.step.ended` and `session.step.failed`. RUNTIME-CONFIRMED: absent from the payload of a text-only step; observed keys were `assistantMessageID, cost, finish, rawFinish, sessionID, tokens`. Whether it is populated after a file write is answered under "Phase 3 probe results" below. The plugin does not use the field.

**What does an interrupted step emit?** RUNTIME-CONFIRMED (interrupt sent while the mock model was mid-stream): `session.step.started`, `session.text.ended` carrying the partial text, `session.step.failed`, then `session.execution.interrupted` with `reason: "user"`. No `session.step.ended`. The server part therefore never schedules a rewrite for an interrupted step, and drops its buffered partial text on `step.failed`. `session.execution.interrupted` itself only discards buffered text of steps that never ended.

## Plugin context

**Does the plugin context expose `ctx.session.message.get` / `list`?** No. RUNTIME-CONFIRMED (`typeof ctx.session.message` is `"undefined"`; `ctx.session` keys are `command, compact, context, create, form, generate, get, hook, instructions, interrupt, list, move, prompt, remove, switchAgent, switchModel, synthetic, update, wait`) and CODE-INSPECTED (`SessionDomain` is a `Pick` that omits `message`). The HTTP client has `session.message.get` and `message.list`; the plugin context does not. What the plugin has instead is `ctx.session.context({ sessionID })`, which returns the session's model-context messages with assistant `content` parts. The server part uses buffered `session.text.ended` payloads first and `ctx.session.context` only when the buffer has nothing (plugin loaded mid-turn, or an on-demand request after eviction). It also probes for `ctx.session.message.get` at runtime so a later host that adds it is used first. UNKNOWN: whether `session.context` omits reverted or compacted messages; it has not been exercised.

**Does `ctx.experimental.generate.text` accept an abort/cancellation signal?** CODE-INSPECTED: yes, `(input, requestOptions?: { signal?: AbortSignal; headers?; onActivity? })`. RUNTIME-CONFIRMED: aborting after 500 ms rejected the call after 501 ms and the mock model server saw the connection close. The rejection message was `All fibers interrupted without error`. Phase 2 can pass the scheduler's signal straight through.

## TUI

**Does `context.ui.panel.open` move keyboard focus?** RUNTIME-CONFIRMED (host v2.4.6, real TUI driven through tmux by `scripts/smoke-tui.mjs`): yes. While the claudish panel is open, typed characters do not reach the composer. `pane.focus.left` (`ctrl+x left` by default) returns focus to the session pane. Escape does not close the panel, and no palette command closes it.

## Sessions

**How do `Session.Info.parentID` and fork metadata distinguish subagent sessions from forks?** RUNTIME-CONFIRMED and CODE-INSPECTED: they are separate fields on `SessionInfo`.

- A child session created with `parentID` has `parentID` set and `fork` unset. `session.created` carries `parentID`.
- A forked session has `parentID` unset and `fork: { sessionID, boundary: { type: "before" | "through", messageID } }`. Forking emits `session.forked` (data: `sessionID`, `parentID` = the source session, `boundary`) and no `session.created` was observed for it.
- Not exercised: a real subagent session started by the agent's task tool. It is assumed to be a `parentID` child. This plugin does not distinguish them yet; both get rewrites.

## RPC

**Any documented RPC call duration limit?** CODE-INSPECTED: none documented. The RPC page lists `rpc.unavailable`, `rpc.method_not_found`, `rpc.invalid_input`, `rpc.invalid_output` and `rpc.internal` as system errors, and a handler gets an `AbortSignal` for cancellation. RUNTIME-CONFIRMED: a handler that slept 65 s completed through the HTTP client against `opencode serve`, so no limit at or under 65 s applies there. UNKNOWN for longer calls and for TUI clients behind the shared service. Phase 1 handlers return immediately (the rewrite itself runs in the background), so this does not constrain the design.

## Other things the work turned up

- The published docs and the installed host differ: the host in use is v2.4.6, the latest package is 2.6.3. The smoke test passes with package 2.6.3 types against host 2.4.6.
- Event subscriptions are live only. Messages completed while the plugin was not loaded have no buffered text and get no automatic rewrite.
- `opencode serve` prints a generated password and requires HTTP Basic auth (`opencode:<password>`); the smoke test reads it from the server's startup log. Configuring `OPENCODE_SERVER_PASSWORD` is reported to be broken on v2 (anomalyco/opencode#45856), so the scripts do not set it.
- The TUI part (`src/tui.tsx`, `src/tui/*`) now runs in a real TUI under `scripts/smoke-tui.mjs` (tmux + `opencode --standalone`, host v2.4.6). RUNTIME-CONFIRMED there: the panel shows the stub rewrite with its label and provider, the footer chip resolves to `claudish: on` without navigation and flips on `/claudish off` / `/claudish on` without remounting, and an open panel refreshes when a style change reschedules the rewrite. The first run caught a real bug, recorded under "Solid runtime copies" below.

## Phase 2: ollama and prompts

Nothing in this section was run against a live ollama; none was installed or started. The request shape and the prompts are checked against the original `rewrite.sh` through `test/fixtures/parity.json`, which was captured by running the original script against a local HTTP server standing in for ollama.

- **Does a live ollama accept `think: false` and `options.temperature`?** UNKNOWN. The body matches the original's byte for byte (as JSON), so the original's behavior is the reference. Manual step: with a pulled model, `curl -s localhost:11434/api/chat -d '{"model":"<m>","stream":false,"think":false,"options":{"temperature":0.3},"messages":[{"role":"user","content":"hi"}]}'` and confirm a `message.content` and no `thinking` field.
- **Does a live ollama return `done_reason: "length"` when output is cut?** UNKNOWN. The original relies on it. Manual step: repeat the call above with `"options":{"num_predict":5}` and check `done_reason`.
- **Is `prompt_eval_count` a reliable signal for silently dropped input?** UNKNOWN. The guard compares the user text's length / 4 against `prompt_eval_count * 1.5`. The system prompt only adds to the count, so a long message that fit is not flagged. The risk is the other direction: if ollama reuses its prompt cache (for example when a retry sends an identical prompt) it may report a much smaller `prompt_eval_count` or omit it, and a retry of a long message could be reported as truncated. Manual step: send the same long request twice and compare `prompt_eval_count`; a missing or zero value is ignored by the guard.
- **Does the 404 mapping to "model not pulled" hold?** UNKNOWN against a live server. Mapped from the original's `grep -i 'not found'` plus HTTP 404, which ollama uses for an unknown model. A 404 from a wrong `ollamaUrl` path would be reported the same way.
- **What do user messages in `ctx.session.context` look like?** CODE-INSPECTED: `SessionMessageUser` has `type: "user"` and a string `text`. The smoke test exercises the call against a real server but the stub provider ignores the question, so whether the question is found at runtime is UNKNOWN. Manual step: with `provider: "ollama"` and a request logger in front of ollama, check the system prompt for "For context, the user asked the assistant".
- **Re-rewrite on a style, language or model change** reschedules, from phase 3 on, only sessions this process admitted or served and whose stored pointer names this instance's directory (see "Session ownership" below). Whether `ctx.session.context` can read another location's sessions is therefore no longer relevant to rescheduling; it stays UNKNOWN.
- **Language and `session.context`**: the original also reads a `language` key from `.claude/settings*.json`; this port does not (OpenCode has no such key). Only the `language` option and `/claudish language` apply.

## Phase 3 probe results

Host `opencode` v2.4.6, Node 24, `PROBE_SLEEP_MS=1000 npm run probe`. The probe's mock model now answers a prompt containing `TOOL` with one prose delta plus a `write` tool call (`finish_reason: "tool_calls"`) and, when the last message has `role: "tool"`, with final prose (`stop`). The session is created with an allow-everything permission rule; no `permission.asked` event was seen.

- **`session.step.ended` cardinality on a tool-call turn.** RUNTIME-CONFIRMED: every step has its own `assistantMessageID`, and each fires `step.ended` exactly once. The tool-call turn produced two assistant messages: the first (`...SolMT2`) with `finish: "tool-calls"` after the model's prose and the tool call, the second (`...Ud3DQE`) with `finish: "stop"` and the final prose. Observed order: `step.started(M1)`, `tool.called(M1)`, `text.ended(M1, #0)`, `tool.success(M1)`, `step.ended(M1, tool-calls)`, `step.started(M2)`, `text.ended(M2, #0)`, `step.ended(M2, stop)`. A shared id across steps was not observed. The shared-id case stays unit-tested only, because a different host version could change it.
- **Ordinal behavior.** RUNTIME-CONFIRMED: `session.text.ended.ordinal` starts at 0 in each assistant message (M1 #0, M2 #0). With one text part per step, restart-versus-continue cannot be told apart in a shared-id turn, since no turn shared an id. UNKNOWN for a step that streams several text parts; manual step: a mock reply with two text blocks separated by a reasoning part, then compare ordinals.
- **`files` after a write.** RUNTIME-CONFIRMED absent: the `step.ended` of the step that called `write` (and succeeded, `tool.success` seen) carried no `files` key. UNKNOWN for `edit`, which the probe did not use because the mock prefers `write`; manual step: make the mock prefer `edit` against an existing file.
- **`finish` presence.** RUNTIME-CONFIRMED present on every observed `step.ended` (`stop`, `tool-calls`) on host 2.4.6. The server part treats a missing or unparseable `finish` as ambiguous (see "Multi-step admission").
- **Cross-instance `rpc.*` events.** RUNTIME-CONFIRMED: instance A emitted `rpc.probe.ping`; the subscription `ctx.event.subscribe({ types: ["rpc.probe.ping"] })` in instance B (a different location) received it, stamped with A's `location.directory`. Instance A received its own event too.
- **Storage backing.** RUNTIME-CONFIRMED: plugin storage lives in the host's SQLite database (`opencode/opencode.db` with `-wal` and `-shm` files under `XDG_DATA_HOME`), not in per-key files and not in a plugin-specific JSON monolith. Three `set` calls writing 30,000 payload bytes grew only the write-ahead log (by about 74 KB) and left the main database file the same size, so a `set` appends to the WAL and does not rewrite a whole-store file. UNKNOWN whether all keys of a plugin share one table row (a rewritten blob) or one row per key; manual step: `sqlite3 opencode.db` against a temp `XDG_DATA_HOME` after the probe, and list the plugin storage table.

## Multi-step admission

A turn with tool calls produces one assistant message per step. A step that finishes with `tool-calls` is not the end of the answer, so the server part does not rewrite it, does not record it, and discards its buffered text (the panel shows one record per session, and narration that a later step replaces would be rewritten unread). Counted as `skippedToolStep`.

A `session.step.ended` whose `finish` is missing or not a string is counted as `skippedAmbiguousFinish`: no record, no sighting consumed, buffered text kept, so a later `stop` for the same message still admits and `/claudish retry` still works. `finish` was runtime-observed present on every step on host 2.4.6, so this tightening affects only a host that stops sending it. The earlier behavior (treating it as `"unknown"` and rewriting) is gone.

## Override propagation

The `overrides` key is shared by every location (see above). Each instance now re-reads it every 5 seconds and before each admission, so a change propagates in about 5 seconds plus latency. Cross-instance `rpc.*` event delivery is confirmed (above), so a refresh on `rpc.claudish.stateUpdated` stamped with another directory is wired as a latency optimization on top of the poll.

## Session ownership

The latest pointer `session/<id>/latest` holds `{ messageID, directory }`. Phase 2 wrote a bare message id string; it still parses, carries no directory, is readable by every location, is rescheduled by none, and is claimed (rewritten with the claimant's directory) by the first on-demand admission, such as `/claudish retry`. An on-demand admission that finds another directory answers with a skipped view and writes nothing (`skippedNotOwner`).

Rescheduling deliberately narrows phase 2's "every session with a pointer": it covers only sessions in this process's in-memory latest map (admitted, or read through the panel's `getRewrite`) whose stored pointer names this directory. A session whose first record has not landed yet has no pointer and counts as owned, because only this instance admits for its own location.

## Failure notices

The TUI toasts from `rewriteUpdated` event payloads only (`kind`, `reason`, `provider`, `model`), so it behaves the same against an in-process server part and the shared background service. RUNTIME-CONFIRMED in a real TUI (`scripts/smoke-tui.mjs` scenario B, host v2.4.6, `provider: "ollama"` against a closed port): one toast naming the provider and model appears on the first failure, dismisses itself, does not take focus (the next prompt typed straight into the composer), and further failures of the same provider, model and kind toast nothing. The panel keeps the full failure detail. STILL UNKNOWN: whether the event delivered to `rpc.events.on` carries `location.directory` in a real TUI — the smoke runs one location only, so the filter never had to reject anything. Manual step: two projects in one server, fail a rewrite in one, and confirm the other's TUI stays quiet.

## Solid runtime copies

RUNTIME-CONFIRMED (transpile cache of the running host plus the behavior above): the host compiles plugin `.tsx`/`.jsx` modules with the Solid JSX transform and rewrites their `solid-js` and `@opentui/*` imports to its own runtime (`opentui:runtime-module:*`). A plain `.ts` module keeps its `solid-js` import from the plugin's own `node_modules` — a second, separate Solid runtime. Signals created in the second runtime render their current value in host components but never subscribe: the footer chip froze at its mount-time value and the open panel never refetched on `rewriteUpdated`, while every imperative path (commands, toasts, RPC calls) worked. Fixed by keeping every runtime `solid-js` import in `.tsx` files (`src/tui/model.tsx` is `.tsx` without JSX for exactly this reason); `test/tui-runtime-imports.test.ts` guards it. Worth reporting upstream: the host's own second loader intends to rewrite package imports in `.ts` files too, but it missed a local one.

## anthropic, openai and codex providers

- **Does the server plugin runtime expose `process.env` and `node:child_process`?** RUNTIME-CONFIRMED (host v2.4.6, private `opencode serve`, `scripts/smoke-e2e.mjs`): yes. In the anthropic scenario `CLAUDISH_ANTHROPIC_KEY`, set in the server's environment, arrived as `x-api-key`. In the codex scenario a stand-in `codex` script first on the server's `PATH` was spawned, received the message on stdin, did not receive the API key variables, and its `-o` file became the rewrite. UNKNOWN for the environment of the shared background service; manual step: export a key, restart the service, rewrite once with `provider: "anthropic"`.
- **Real `codex exec`.** UNKNOWN: only the flags were checked, against `codex exec --help` of codex-cli 0.177.4. Manual step: set `provider: "codex"`, rewrite one answer, then check the latency, whether `-c model_reasoning_effort=low` takes effect, what appears under `~/.codex` despite `--ephemeral` (history, logs, project trust entries), and whether the user's global instructions or MCP servers affect the rewrite.
- **codex on Windows.** UNKNOWN. An npm install provides `codex.cmd`, which `spawn` without a shell is not expected to start.
- **Model-not-found envelopes.** Taken from vendor documentation, UNKNOWN live: Anthropic HTTP 404 with `error.type: "not_found_error"`; OpenAI `error.code: "model_not_found"`. Manual step: set a nonexistent model for each and check that the panel says the vendor has no model of that name. An OpenAI-compatible server with a different envelope is reported as a provider error instead.
- **Live API calls** are not automated. Manual step: with a real key, rewrite one answer with each of `anthropic` and `openai` and default settings, which also checks the default model names and `reasoning_effort: "none"`.
