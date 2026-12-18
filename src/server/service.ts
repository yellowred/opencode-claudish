import { labelFor } from "../core/labels.js"
import { passesGate } from "../core/prose.js"
import { buildSystemPrompt } from "../core/prompt.js"
import { boundedText, EVENT_NAME_LIMIT, EVENT_REASON_LIMIT, SHORT_REASON, type NoticeKind, type OverridePatch, Overrides, ProviderID, RewriteStatus, RewriteView, Settings, StateView } from "../protocol.js"
import { Deduper, isUsableFinish, normalizeEvent, REMOTE_STATE_EVENT, TOOL_CALLS_FINISH, type NormalizedEvent, type RawEvent } from "./events.js"
import { ProviderError, type ProviderErrorKind, type RewriteProvider } from "./provider.js"
import type { QuestionSource } from "./question.js"
import { Scheduler } from "./scheduler.js"
import { resolveSettings } from "./settings.js"
import type { LatestPointer, Store, StoredRewrite } from "./store.js"
import type { EventFed, TextSource } from "./text.js"

export interface ServiceDeps {
  store: Store
  text: TextSource
  /** Receives every normalized event before it is handled, so the text source can buffer. */
  feed?: EventFed
  provider: (id: string, settings: Settings) => RewriteProvider | undefined
  /** Source of the user's question, used as prompt context; the rewrite proceeds without it. */
  question?: QuestionSource
  /** Reads the prompt file; undefined when it is missing or unreadable. */
  readFile?: (path: string) => Promise<string | undefined>
  options: Readonly<Record<string, unknown>>
  publishRewrite: (sessionID: string, messageID: string, status: RewriteStatus, detail?: PublishDetail) => Promise<void> | void
  publishState: () => Promise<void> | void
  log?: (message: string) => void
  now?: () => number
  scheduler?: Scheduler
  /** This plugin instance's directory; events stamped with another location are ignored. */
  location?: string
  /** Schedules a one-shot callback and returns its canceller; the override poll runs on it. */
  after?: (callback: () => void, ms: number) => () => void
}

/** How often each instance re-reads the overrides that every location shares. */
export const OVERRIDE_POLL_MS = 5000

function defaultAfter(callback: () => void, ms: number): () => void {
  const timer = setTimeout(callback, ms)
  timer.unref?.()
  return () => clearTimeout(timer)
}

/** An unpersisted local change, replayed on top of the stored value once storage recovers. */
type OverrideChange = OverridePatch | "reset"

function applyChange(base: Overrides, change: OverrideChange): Overrides {
  if (change === "reset") return {}
  const next: Overrides = { ...base }
  if (change.enabled !== undefined) next.enabled = change.enabled
  if (change.style !== undefined) {
    if (change.style === "") delete next.style
    else next.style = change.style
  }
  if (change.language !== undefined) {
    if (change.language === "") delete next.language
    else next.language = change.language
  }
  if (change.model !== undefined) {
    if (change.model === "") delete next.model
    else next.model = change.model
  }
  return next
}

function sameOverrides(a: Overrides, b: Overrides): boolean {
  return JSON.stringify([a.enabled, a.style, a.language, a.model]) === JSON.stringify([b.enabled, b.style, b.language, b.model])
}

/** What a notice needs to say why a rewrite did not happen, without an RPC call. */
export interface PublishDetail {
  kind?: NoticeKind
  reason?: string
  provider?: string
  model?: string
}

function detailOf(record: StoredRewrite): PublishDetail {
  return {
    ...(record.kind === undefined ? {} : { kind: record.kind }),
    ...(record.reason === undefined ? {} : { reason: boundedText(record.reason, EVENT_REASON_LIMIT) }),
    provider: boundedText(record.provider, EVENT_NAME_LIMIT),
    model: boundedText(record.model, EVENT_NAME_LIMIT),
  }
}

interface Pending {
  sessionID: string
  startedAt: number
  jobID: number
}

export interface Counters {
  scheduled: number
  committed: number
  failed: number
  skippedFinish: number
  skippedToolStep: number
  skippedAmbiguousFinish: number
  skippedDisabled: number
  skippedDuplicate: number
  skippedNoText: number
  skippedShort: number
  skippedNoModel: number
  rescheduled: number
  skippedOtherLocation: number
  /** On-demand admission refused because the session's pointer names another location. */
  skippedNotOwner: number
  /** Rescheduling passed over a session whose pointer is legacy or names another location. */
  rescheduleNotOwner: number
  /** Rescheduling passed over a session whose text was unavailable. */
  rescheduleNoText: number
  /** Rescheduling passed over a session that changed, or a pass that a newer one replaced, while it waited on storage. */
  rescheduleStale: number
  /** An override read failed; the cached overrides were kept. */
  overridesRefreshFailed: number
  /** A change made through another location was adopted. */
  overridesAdopted: number
  /** A local override change could not be persisted and is applied locally only. */
  overridesPersistFailed: number
  /** A refresh was triggered by another location's state event. */
  overridesEventRefreshes: number
  /** A state event stamped with this location (or none), ignored on receipt. */
  stateEventsIgnored: number
  discardedStale: number
}

export const NO_MODEL_REASON = "set the model option or /claudish model <name>"
export const NOT_OWNER_REASON = "the session belongs to another location"

function failureReason(kind: ProviderErrorKind, settings: Settings): string {
  switch (kind) {
    case "timeout":
      return "the rewrite timed out"
    case "unreachable":
      return "the rewrite provider could not be reached"
    case "empty":
      return "the provider returned an empty rewrite"
    case "model_missing":
      return `the model ${settings.model} is not pulled; run: ollama pull ${settings.model}`
    case "provider_error":
      return "the provider returned an error"
    case "truncated":
      return "the rewrite hit the model's output limit"
  }
}

/** The stub ignores the model, and the codex CLI falls back to its configured default. */
function modelRequired(provider: ProviderID): boolean {
  return provider !== "stub" && provider !== "codex"
}

/** The settings that change what a rewrite says. */
function rewriteKey(settings: Settings): string {
  return JSON.stringify([settings.style, settings.language, settings.model, settings.promptFile])
}

export class Service {
  readonly counters: Counters = {
    scheduled: 0,
    committed: 0,
    failed: 0,
    skippedFinish: 0,
    skippedToolStep: 0,
    skippedAmbiguousFinish: 0,
    skippedDisabled: 0,
    skippedDuplicate: 0,
    skippedNoText: 0,
    skippedShort: 0,
    skippedNoModel: 0,
    rescheduled: 0,
    skippedOtherLocation: 0,
    skippedNotOwner: 0,
    rescheduleNotOwner: 0,
    rescheduleNoText: 0,
    rescheduleStale: 0,
    overridesRefreshFailed: 0,
    overridesAdopted: 0,
    overridesPersistFailed: 0,
    overridesEventRefreshes: 0,
    stateEventsIgnored: 0,
    discardedStale: 0,
  }

  private readonly store: Store
  private readonly scheduler: Scheduler
  private readonly dedupe = new Deduper()
  private readonly pending = new Map<string, Pending>()
  private readonly latestInMemory = new Map<string, string>()
  private readonly generations = new Map<string, number>()
  private overrides: Overrides = {}
  /** Serializes every read and write of the shared overrides key. */
  private overridesChain: Promise<void> = Promise.resolve()
  private queuedRefresh: Promise<void> | undefined
  private unpersisted: OverrideChange[] = []
  private cancelPoll: (() => void) | undefined
  private disposed = false
  private epoch = 0
  private jobSeq = 0
  private rescheduleSeq = 0
  private readonly log: (message: string) => void
  private readonly now: () => number

  constructor(private readonly deps: ServiceDeps) {
    this.store = deps.store
    this.log = deps.log ?? (() => {})
    this.now = deps.now ?? Date.now
    this.scheduler = deps.scheduler ?? new Scheduler(1, (error) => this.log(`claudish: job failed unexpectedly: ${String(error)}`))
  }

  async init(): Promise<void> {
    const read = await this.store.readOverrides()
    if (read.kind === "value") this.overrides = read.overrides
    else if (read.kind === "failed") this.counters.overridesRefreshFailed++
  }

  /** Starts the non-overlapping poll that picks up overrides changed through another location. */
  startPolling(): void {
    if (this.cancelPoll || this.disposed) return
    const after = this.deps.after ?? defaultAfter
    const tick = (): void => {
      this.cancelPoll = after(() => {
        void this.refreshOverrides().finally(() => {
          if (!this.disposed) tick()
        })
      }, OVERRIDE_POLL_MS)
    }
    tick()
  }

  dispose(): void {
    this.disposed = true
    this.cancelPoll?.()
    this.cancelPoll = undefined
    this.scheduler.close()
    this.pending.clear()
  }

  getState(): StateView {
    return resolveSettings(this.overrides, this.deps.options)
  }

  /** The state after a fresh read of the shared overrides. */
  async getFreshState(): Promise<StateView> {
    await this.refreshOverrides()
    return this.getState()
  }

  setOverride(patch: OverridePatch): Promise<StateView> {
    return this.change(patch)
  }

  resetOverrides(): Promise<StateView> {
    return this.change("reset")
  }

  /**
   * Re-reads the shared overrides and adopts what is stored. Never rejects. A refresh already queued
   * behind the running operation serves every caller that arrives before it starts.
   */
  refreshOverrides(): Promise<void> {
    if (this.queuedRefresh) return this.queuedRefresh
    const run = this.enqueueOverrides(async () => {
      this.queuedRefresh = undefined
      const stored = await this.readStored()
      if (!stored) return
      const wanted = this.withUnpersisted(stored)
      if (this.unpersisted.length > 0 && (await this.persist(wanted))) this.unpersisted = []
      this.adopt(wanted, "remote")
    }).catch((error: unknown) => this.log(`claudish: refreshing overrides failed: ${errorMessage(error)}`))
    this.queuedRefresh = run
    return run
  }

  private enqueueOverrides<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.overridesChain.then(operation)
    this.overridesChain = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  /** The stored overrides, or undefined (counted) when the read failed and the cache must stand. */
  private async readStored(): Promise<Overrides | undefined> {
    const read = await this.store.readOverrides()
    if (read.kind === "failed") {
      this.counters.overridesRefreshFailed++
      return undefined
    }
    return read.kind === "value" ? read.overrides : {}
  }

  private withUnpersisted(stored: Overrides): Overrides {
    return this.unpersisted.reduce<Overrides>((base, change) => applyChange(base, change), stored)
  }

  private persist(overrides: Overrides): Promise<boolean> {
    return Object.keys(overrides).length === 0 ? this.store.clearOverrides() : this.store.putOverrides(overrides)
  }

  /** Merges the change into the stored snapshot, writes it, then applies it locally. */
  private change(change: OverrideChange): Promise<StateView> {
    return this.enqueueOverrides(async () => {
      const stored = await this.readStored()
      const base = stored === undefined ? this.overrides : this.withUnpersisted(stored)
      const next = applyChange(base, change)
      if (await this.persist(next)) {
        this.unpersisted = []
      } else {
        this.counters.overridesPersistFailed++
        if (this.unpersisted.length === 0) this.log("claudish: overrides could not be saved; applied for this session only until storage recovers")
        this.unpersisted = change === "reset" ? ["reset"] : [...this.unpersisted, change]
      }
      this.adopt(next, "local")
      return this.getState()
    })
  }

  /** Makes `next` the cached overrides and applies the consequences of the effective change. */
  private adopt(next: Overrides, origin: "local" | "remote"): void {
    if (sameOverrides(this.overrides, next)) return
    // No await between the comparison above and the assignment below: a concurrent adoption cannot interleave.
    const before = this.getState()
    this.overrides = next
    const after = this.getState()
    if (origin === "remote") this.counters.overridesAdopted++
    this.afterStateChange(before, after)
  }

  async handleEvent(raw: RawEvent): Promise<void> {
    // Every location's plugin instance receives every location's events; without this filter
    // each instance would rewrite the same message.
    const directory = raw.location?.directory
    if (raw.type === REMOTE_STATE_EVENT) {
      // Another location's change reaches this instance sooner than the poll would; our own is already applied.
      if (directory === undefined || directory === this.deps.location) {
        this.counters.stateEventsIgnored++
        return
      }
      this.counters.overridesEventRefreshes++
      return this.refreshOverrides()
    }
    if (this.deps.location !== undefined && directory !== undefined && directory !== this.deps.location) {
      this.counters.skippedOtherLocation++
      return
    }
    const event = normalizeEvent(raw)
    if (!event) return
    this.deps.feed?.observe(event)
    switch (event.kind) {
      case "stepEnded":
        return this.onStepEnded(event)
      case "sessionDeleted":
      case "revertCommitted":
        return this.dropSession(event.sessionID)
      default:
        return
    }
  }

  async getRewrite(input: { sessionID: string; messageID?: string; retry?: boolean }): Promise<RewriteView> {
    const { sessionID } = input
    const retry = input.retry === true
    const messageID = input.messageID ?? (await this.latestMessageID(sessionID))
    if (!messageID) return { status: "none" }

    const pending = this.pending.get(messageID)
    if (pending) return { status: "pending", messageID, startedAt: pending.startedAt }

    const stored = await this.store.getRewrite(sessionID, messageID)
    if (stored && !(retry && stored.status !== "ready")) return viewOf(messageID, stored)
    if (!stored && input.messageID === undefined) return { status: "none" }

    if (this.ownedElsewhere(await this.store.getLatestPointer(sessionID))) {
      this.counters.skippedNotOwner++
      return { status: "skipped", messageID, reason: NOT_OWNER_REASON }
    }
    if (!retry && !this.getState().settings.enabled) return { status: "skipped", messageID, reason: "claudish is off" }
    const text = await this.deps.text.take(sessionID, messageID)
    if (text === undefined) {
      return { status: "skipped", messageID, reason: "the message text is no longer available" }
    }
    return this.admit(sessionID, messageID, text, { supersede: false, force: retry })
  }

  /** The session's newest message id; a stored pointer read here also marks the session as used by this process. */
  private async latestMessageID(sessionID: string): Promise<string | undefined> {
    const known = this.latestInMemory.get(sessionID)
    if (known !== undefined) return known
    const generation = this.generation(sessionID)
    const pointer = await this.store.getLatestPointer(sessionID)
    if (pointer && generation === this.generation(sessionID)) this.latestInMemory.set(sessionID, pointer.messageID)
    return pointer?.messageID
  }

  /** True when the pointer names a location other than this instance's. A missing or legacy pointer can be claimed. */
  private ownedElsewhere(pointer: LatestPointer | undefined): boolean {
    const own = this.deps.location
    return own !== undefined && pointer?.directory !== undefined && pointer.directory !== own
  }

  private afterStateChange(before: StateView, after: StateView): void {
    if (before.settings.enabled && !after.settings.enabled) this.abortAll()
    // Not awaited: a subscriber's reaction may refresh through the override chain this call runs inside.
    if (JSON.stringify(before) !== JSON.stringify(after)) void this.safely(() => this.deps.publishState())
    if (after.settings.enabled && rewriteKey(before.settings) !== rewriteKey(after.settings)) {
      void this.rescheduleLatest().catch((error: unknown) => this.log(`claudish: rescheduling failed: ${errorMessage(error)}`))
    }
  }

  /**
   * Re-runs the newest message of the sessions this process has admitted or served and this location owns.
   * Plugin storage is shared by every location and outlives the process, so scanning it would queue every
   * session ever rewritten, including other locations' sessions that session.context may or may not read.
   */
  private async rescheduleLatest(): Promise<void> {
    const pass = ++this.rescheduleSeq
    for (const [sessionID, messageID] of [...this.latestInMemory]) {
      if (pass !== this.rescheduleSeq) return
      const generation = this.generation(sessionID)
      const pointer = await this.store.getLatestPointer(sessionID)
      // An admitted session whose first record has not landed has no pointer yet; only this instance admits.
      const own = this.deps.location
      if (own !== undefined && pointer !== undefined && pointer.directory !== own) {
        this.counters.rescheduleNotOwner++
        continue
      }
      const text = await this.deps.text.take(sessionID, messageID)
      if (text === undefined) {
        this.counters.rescheduleNoText++
        continue
      }
      if (
        pass !== this.rescheduleSeq ||
        generation !== this.generation(sessionID) ||
        this.latestInMemory.get(sessionID) !== messageID ||
        !this.getState().settings.enabled
      ) {
        this.counters.rescheduleStale++
        continue
      }
      this.dedupe.forget(messageID)
      this.counters.rescheduled++
      await this.admit(sessionID, messageID, text, { supersede: true, force: false })
    }
  }

  /** Applies the prose gate and the model requirement, then schedules the rewrite. */
  private async admit(
    sessionID: string,
    messageID: string,
    text: string,
    mode: { supersede: boolean; force: boolean },
  ): Promise<RewriteView> {
    const settings = this.getState().settings
    if (!mode.force && !passesGate(text, settings.minChars)) {
      this.counters.skippedShort++
      return this.commitSkipped(sessionID, messageID, SHORT_REASON, mode.supersede)
    }
    if (settings.model === "" && modelRequired(settings.provider)) {
      this.counters.skippedNoModel++
      return this.commitSkipped(sessionID, messageID, NO_MODEL_REASON, mode.supersede, "no_model")
    }
    this.schedule(sessionID, messageID, text, mode.supersede)
    return { status: "pending", messageID, startedAt: this.pending.get(messageID)?.startedAt ?? this.now() }
  }

  private async commitSkipped(
    sessionID: string,
    messageID: string,
    reason: string,
    supersede: boolean,
    kind?: NoticeKind,
  ): Promise<RewriteView> {
    const settings = this.getState().settings
    const generation = this.generation(sessionID)
    if (supersede) this.cancelSessionJobs(sessionID)
    const record: StoredRewrite = {
      status: "skipped",
      reason,
      ...(kind === undefined ? {} : { kind }),
      provider: settings.provider,
      model: settings.model,
      at: this.now(),
    }
    await this.store.putRewrite(sessionID, messageID, record, this.deps.location)
    if (generation !== this.generation(sessionID)) {
      await this.store.clearSession(sessionID)
      return { status: "none" }
    }
    this.latestInMemory.set(sessionID, messageID)
    await this.publish(sessionID, messageID, "skipped", detailOf(record))
    return { status: "skipped", messageID, reason }
  }

  private async onStepEnded(event: Extract<NormalizedEvent, { kind: "stepEnded" }>): Promise<void> {
    const { sessionID, assistantMessageID: messageID } = event
    if (event.finish === undefined) {
      // Might be terminal, so the buffered text and the sighting are kept for a later stop or /claudish retry.
      this.counters.skippedAmbiguousFinish++
      return
    }
    if (event.finish === TOOL_CALLS_FINISH) {
      this.counters.skippedToolStep++
      return
    }
    if (!isUsableFinish(event.finish)) {
      this.counters.skippedFinish++
      return
    }
    await this.refreshOverrides()
    if (!this.getState().settings.enabled) {
      this.counters.skippedDisabled++
      return
    }
    if (!this.dedupe.firstSighting(messageID) || (await this.store.getRewrite(sessionID, messageID))) {
      this.counters.skippedDuplicate++
      return
    }
    const text = await this.deps.text.take(sessionID, messageID)
    if (text === undefined) {
      this.counters.skippedNoText++
      return
    }
    await this.admit(sessionID, messageID, text, { supersede: true, force: false })
  }

  private schedule(sessionID: string, messageID: string, text: string, supersede: boolean): void {
    const jobID = ++this.jobSeq
    const epoch = this.epoch
    const generation = this.generation(sessionID)
    const isStale = () => epoch !== this.epoch || generation !== this.generation(sessionID)
    this.pending.set(messageID, { sessionID, startedAt: this.now(), jobID })
    this.latestInMemory.set(sessionID, messageID)
    this.counters.scheduled++
    void this.publish(sessionID, messageID, "pending")
    this.scheduler.submit({
      sessionID,
      key: messageID,
      supersede,
      onDropped: () => this.release(sessionID, messageID, jobID),
      run: (signal) => this.execute({ sessionID, messageID, jobID, text, signal, isStale, generation }),
    })
  }

  private async execute(job: {
    sessionID: string
    messageID: string
    jobID: number
    text: string
    signal: AbortSignal
    isStale: () => boolean
    generation: number
  }): Promise<void> {
    const { sessionID, messageID, jobID, signal } = job
    const settings = this.getState().settings
    const owns = () => this.pending.get(messageID)?.jobID === jobID

    let record: StoredRewrite
    try {
      const provider = this.deps.provider(settings.provider, settings)
      if (!provider) throw new ProviderError("unreachable", `unknown provider "${settings.provider}"`)
      const question = await this.deps.question?.find(sessionID, messageID)
      const promptFileText = settings.promptFile === "" ? undefined : await this.deps.readFile?.(settings.promptFile)
      const system = buildSystemPrompt({
        style: settings.style,
        language: settings.language,
        promptFileText,
        question,
      })
      const result = await provider.rewrite({ text: job.text, system, model: settings.model, signal })
      const text = result.text.trim()
      if (text.length === 0) throw new ProviderError("empty", "empty rewrite")
      record = {
        status: "ready",
        text,
        label: labelFor(settings.style, settings.language),
        provider: settings.provider,
        model: settings.model,
        at: this.now(),
      }
    } catch (error) {
      if (signal.aborted || job.isStale() || !owns()) {
        this.counters.discardedStale++
        this.release(sessionID, messageID, jobID)
        return
      }
      record = {
        status: "failed",
        kind: error instanceof ProviderError ? error.kind : "provider_error",
        reason:
          error instanceof ProviderError
            ? (error.userMessage ?? failureReason(error.kind, settings))
            : `unexpected error: ${errorMessage(error)}`,
        provider: settings.provider,
        model: settings.model,
        at: this.now(),
      }
    }

    if (signal.aborted || job.isStale() || !owns()) {
      this.counters.discardedStale++
      this.release(sessionID, messageID, jobID)
      return
    }
    await this.store.putRewrite(sessionID, messageID, record, this.deps.location)
    // The write is asynchronous, so the session may have been deleted or reverted while it landed.
    if (job.generation !== this.generation(sessionID)) {
      this.counters.discardedStale++
      await this.store.clearSession(sessionID)
      this.release(sessionID, messageID, jobID)
      return
    }
    if (!owns()) return
    this.pending.delete(messageID)
    if (record.status === "ready") this.counters.committed++
    else this.counters.failed++
    await this.publish(sessionID, messageID, record.status, detailOf(record))
  }

  private release(sessionID: string, messageID: string, jobID: number): void {
    if (this.pending.get(messageID)?.jobID !== jobID) return
    this.pending.delete(messageID)
    void this.publish(sessionID, messageID, "none")
  }

  private abortAll(): void {
    this.epoch++
    this.scheduler.cancelAll()
    for (const [messageID, pending] of [...this.pending]) {
      this.pending.delete(messageID)
      void this.publish(pending.sessionID, messageID, "none")
    }
  }

  private cancelSessionJobs(sessionID: string): void {
    this.scheduler.cancelSession(sessionID)
    for (const [messageID, pending] of [...this.pending]) {
      if (pending.sessionID !== sessionID) continue
      this.pending.delete(messageID)
      void this.publish(sessionID, messageID, "none")
    }
  }

  private async dropSession(sessionID: string): Promise<void> {
    this.generations.set(sessionID, this.generation(sessionID) + 1)
    this.cancelSessionJobs(sessionID)
    this.latestInMemory.delete(sessionID)
    // The revert event names only its target message and not which later messages it removed,
    // so every record of the session is dropped rather than risk showing a reverted answer.
    await this.store.clearSession(sessionID)
  }

  private generation(sessionID: string): number {
    return this.generations.get(sessionID) ?? 0
  }

  private async publish(sessionID: string, messageID: string, status: RewriteStatus, detail?: PublishDetail): Promise<void> {
    await this.safely(() => this.deps.publishRewrite(sessionID, messageID, status, detail))
  }

  private async safely(action: () => Promise<void> | void): Promise<void> {
    try {
      await action()
    } catch (error) {
      this.log(`claudish: publishing an event failed: ${errorMessage(error)}`)
    }
  }
}

function viewOf(messageID: string, record: StoredRewrite): RewriteView {
  return {
    status: record.status,
    messageID,
    ...(record.text === undefined ? {} : { text: record.text }),
    ...(record.label === undefined ? {} : { label: record.label }),
    ...(record.reason === undefined ? {} : { reason: record.reason }),
    provider: record.provider,
    model: record.model,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
