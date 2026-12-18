# Platform checklist (phases 1 and 2)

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
- The `overrides` key is shared by every location. Each instance caches it at setup, so an override set through one location's RPC reaches another location's instance only after its next restart. Unresolved; a later phase should re-read the key or publish a cross-instance event.

## Step events

**Does `session.step.ended` fire exactly once per assistant message?** RUNTIME-CONFIRMED for single-step turns (one `step.started`, one `text.ended`, one `step.ended` per assistant message, in both projects). UNKNOWN for multi-step turns with tool calls. The schema gives every step its own `assistantMessageID`, so each step would produce its own `step.ended`. Manual step: run a prompt that makes the agent call a tool, then count `session.step.ended` events per `assistantMessageID` (the probe plugin's `report` RPC lists them). The service already ignores repeats of an id.

**Does its payload include a `files` field, and is it populated?** CODE-INSPECTED: `files?: RelativePath[]` is optional on both `session.step.ended` and `session.step.failed`. RUNTIME-CONFIRMED: absent from the payload of a text-only step; observed keys were `assistantMessageID, cost, finish, rawFinish, sessionID, tokens`. UNKNOWN whether it is populated after a file edit. Manual step: have the agent edit a file and read `data.files` from the probe report. The plugin does not use the field.

**What does an interrupted step emit?** RUNTIME-CONFIRMED (interrupt sent while the mock model was mid-stream): `session.step.started`, `session.text.ended` carrying the partial text, `session.step.failed`, then `session.execution.interrupted` with `reason: "user"`. No `session.step.ended`. The server part therefore never schedules a rewrite for an interrupted step, and drops its buffered partial text on `step.failed`. `session.execution.interrupted` itself only discards buffered text of steps that never ended.

## Plugin context

**Does the plugin context expose `ctx.session.message.get` / `list`?** No. RUNTIME-CONFIRMED (`typeof ctx.session.message` is `"undefined"`; `ctx.session` keys are `command, compact, context, create, form, generate, get, hook, instructions, interrupt, list, move, prompt, remove, switchAgent, switchModel, synthetic, update, wait`) and CODE-INSPECTED (`SessionDomain` is a `Pick` that omits `message`). The HTTP client has `session.message.get` and `message.list`; the plugin context does not. What the plugin has instead is `ctx.session.context({ sessionID })`, which returns the session's model-context messages with assistant `content` parts. The server part uses buffered `session.text.ended` payloads first and `ctx.session.context` only when the buffer has nothing (plugin loaded mid-turn, or an on-demand request after eviction). It also probes for `ctx.session.message.get` at runtime so a later host that adds it is used first. UNKNOWN: whether `session.context` omits reverted or compacted messages; it has not been exercised.

**Does `ctx.experimental.generate.text` accept an abort/cancellation signal?** CODE-INSPECTED: yes, `(input, requestOptions?: { signal?: AbortSignal; headers?; onActivity? })`. RUNTIME-CONFIRMED: aborting after 500 ms rejected the call after 501 ms and the mock model server saw the connection close. The rejection message was `All fibers interrupted without error`. Phase 2 can pass the scheduler's signal straight through.

## TUI

**Does `context.ui.panel.open` move keyboard focus?** UNKNOWN. CODE-INSPECTED only: `open(name, { presentation? }): boolean` returns false outside a session. The panel input has `focused` and a `focus()` action, and the docs say the host owns "sizing, focus, and full-screen presentation" and that a panel's keymap layers are active "only while the panel owns input". That suggests focus is tracked separately from opening, but nothing states whether `open` sets it. Manual step: run `/claudish panel` in a session, type a character, and see whether it reaches the prompt or the panel; then print `panel.focused` from the render input (add it to the panel's header text).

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
- The TUI part (`src/tui.tsx`, `src/tui/*`) is typechecked but has not been run in a real TUI. Manual check: load the plugin in a project's `opencode.json`, start `opencode --standalone` there, send a prompt, run `/claudish panel`, and confirm the stub rewrite appears, the footer shows `claudish: on`, and `/claudish off` / `/claudish on` toggles it.

## Phase 2: ollama and prompts

Nothing in this section was run against a live ollama; none was installed or started. The request shape and the prompts are checked against the original `rewrite.sh` through `test/fixtures/parity.json`, which was captured by running the original script against a local HTTP server standing in for ollama.

- **Does a live ollama accept `think: false` and `options.temperature`?** UNKNOWN. The body matches the original's byte for byte (as JSON), so the original's behavior is the reference. Manual step: with a pulled model, `curl -s localhost:11434/api/chat -d '{"model":"<m>","stream":false,"think":false,"options":{"temperature":0.3},"messages":[{"role":"user","content":"hi"}]}'` and confirm a `message.content` and no `thinking` field.
- **Does a live ollama return `done_reason: "length"` when output is cut?** UNKNOWN. The original relies on it. Manual step: repeat the call above with `"options":{"num_predict":5}` and check `done_reason`.
- **Is `prompt_eval_count` a reliable signal for silently dropped input?** UNKNOWN. The guard compares the user text's length / 4 against `prompt_eval_count * 1.5`. The system prompt only adds to the count, so a long message that fit is not flagged. The risk is the other direction: if ollama reuses its prompt cache (for example when a retry sends an identical prompt) it may report a much smaller `prompt_eval_count` or omit it, and a retry of a long message could be reported as truncated. Manual step: send the same long request twice and compare `prompt_eval_count`; a missing or zero value is ignored by the guard.
- **Does the 404 mapping to "model not pulled" hold?** UNKNOWN against a live server. Mapped from the original's `grep -i 'not found'` plus HTTP 404, which ollama uses for an unknown model. A 404 from a wrong `ollamaUrl` path would be reported the same way.
- **What do user messages in `ctx.session.context` look like?** CODE-INSPECTED: `SessionMessageUser` has `type: "user"` and a string `text`. The smoke test exercises the call against a real server but the stub provider ignores the question, so whether the question is found at runtime is UNKNOWN. Manual step: with `provider: "ollama"` and a request logger in front of ollama, check the system prompt for "For context, the user asked the assistant".
- **Re-rewrite on a style, language or model change** reschedules the newest message of every session with a stored pointer. Plugin storage is global per plugin id (see above), so an instance may also re-run sessions from other locations, if `ctx.session.context` can read them. UNKNOWN whether it can.
- **Language and `session.context`**: the original also reads a `language` key from `.claude/settings*.json`; this port does not (OpenCode has no such key). Only the `language` option and `/claudish language` apply.
