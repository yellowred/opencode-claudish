import type { Overrides, RewriteStatus, RewriteView, StateView } from "../protocol.js"
import { Deduper, isUsableFinish, normalizeEvent, type NormalizedEvent, type RawEvent } from "./events.js"
import { ProviderError, type RewriteProvider } from "./provider.js"
import { Scheduler } from "./scheduler.js"
import { resolveSettings } from "./settings.js"
import type { Store, StoredRewrite } from "./store.js"
import type { EventFed, TextSource } from "./text.js"

export interface ServiceDeps {
  store: Store
  text: TextSource
  /** Receives every normalized event before it is handled, so the text source can buffer. */
  feed?: EventFed
  provider: (id: string) => RewriteProvider | undefined
  options: Readonly<Record<string, unknown>>
  publishRewrite: (sessionID: string, messageID: string, status: RewriteStatus) => Promise<void> | void
  publishState: () => Promise<void> | void
  log?: (message: string) => void
  now?: () => number
  scheduler?: Scheduler
  /** This plugin instance's directory; events stamped with another location are ignored. */
  location?: string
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
  skippedDisabled: number
  skippedDuplicate: number
  skippedNoText: number
  skippedOtherLocation: number
  discardedStale: number
}

const FAILURE_REASONS = {
  timeout: "the rewrite timed out",
  unreachable: "the rewrite provider could not be reached",
  empty: "the provider returned an empty rewrite",
} as const

export class Service {
  readonly counters: Counters = {
    scheduled: 0,
    committed: 0,
    failed: 0,
    skippedFinish: 0,
    skippedDisabled: 0,
    skippedDuplicate: 0,
    skippedNoText: 0,
    skippedOtherLocation: 0,
    discardedStale: 0,
  }

  private readonly store: Store
  private readonly scheduler: Scheduler
  private readonly dedupe = new Deduper()
  private readonly pending = new Map<string, Pending>()
  private readonly latestInMemory = new Map<string, string>()
  private readonly generations = new Map<string, number>()
  private overrides: Overrides = {}
  private epoch = 0
  private jobSeq = 0
  private readonly log: (message: string) => void
  private readonly now: () => number

  constructor(private readonly deps: ServiceDeps) {
    this.store = deps.store
    this.log = deps.log ?? (() => {})
    this.now = deps.now ?? Date.now
    this.scheduler = deps.scheduler ?? new Scheduler(1, (error) => this.log(`claudish: job failed unexpectedly: ${String(error)}`))
  }

  async init(): Promise<void> {
    this.overrides = await this.store.getOverrides()
  }

  dispose(): void {
    this.scheduler.close()
    this.pending.clear()
  }

  getState(): StateView {
    return resolveSettings(this.overrides, this.deps.options)
  }

  async setOverride(patch: Overrides): Promise<StateView> {
    const wasEnabled = this.getState().settings.enabled
    this.overrides = { ...this.overrides, ...patch }
    await this.store.putOverrides(this.overrides)
    await this.afterStateChange(wasEnabled)
    return this.getState()
  }

  async resetOverrides(): Promise<StateView> {
    const wasEnabled = this.getState().settings.enabled
    this.overrides = {}
    await this.store.clearOverrides()
    await this.afterStateChange(wasEnabled)
    return this.getState()
  }

  async handleEvent(raw: RawEvent): Promise<void> {
    // Every location's plugin instance receives every location's events; without this filter
    // each instance would rewrite the same message.
    const directory = raw.location?.directory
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
    const messageID = input.messageID ?? this.latestInMemory.get(sessionID) ?? (await this.store.getLatest(sessionID))
    if (!messageID) return { status: "none" }

    const pending = this.pending.get(messageID)
    if (pending) return { status: "pending", messageID, startedAt: pending.startedAt }

    const stored = await this.store.getRewrite(sessionID, messageID)
    if (stored && !(input.retry && stored.status !== "ready")) return viewOf(messageID, stored)
    if (!stored && input.messageID === undefined) return { status: "none" }

    if (!this.getState().settings.enabled) return { status: "skipped", messageID, reason: "claudish is off" }
    const text = await this.deps.text.take(sessionID, messageID)
    if (text === undefined) {
      return { status: "skipped", messageID, reason: "the message text is no longer available" }
    }
    this.schedule(sessionID, messageID, text, false)
    return { status: "pending", messageID, startedAt: this.pending.get(messageID)?.startedAt ?? this.now() }
  }

  private async afterStateChange(wasEnabled: boolean): Promise<void> {
    if (wasEnabled && !this.getState().settings.enabled) this.abortAll()
    await this.safely(() => this.deps.publishState())
  }

  private async onStepEnded(event: Extract<NormalizedEvent, { kind: "stepEnded" }>): Promise<void> {
    const { sessionID, assistantMessageID: messageID } = event
    if (!isUsableFinish(event.finish)) {
      this.counters.skippedFinish++
      return
    }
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
    this.schedule(sessionID, messageID, text, true)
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
      const provider = this.deps.provider(settings.provider)
      if (!provider) throw new ProviderError("unreachable", `unknown provider "${settings.provider}"`)
      const result = await provider.rewrite({ text: job.text, model: settings.model, signal })
      const text = result.text.trim()
      if (text.length === 0) throw new ProviderError("empty", "empty rewrite")
      record = {
        status: "ready",
        text,
        ...(result.label === undefined ? {} : { label: result.label }),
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
        reason: error instanceof ProviderError ? FAILURE_REASONS[error.kind] : `unexpected error: ${errorMessage(error)}`,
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
    await this.store.putRewrite(sessionID, messageID, record)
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
    await this.publish(sessionID, messageID, record.status)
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

  private async dropSession(sessionID: string): Promise<void> {
    this.generations.set(sessionID, this.generation(sessionID) + 1)
    this.scheduler.cancelSession(sessionID)
    this.latestInMemory.delete(sessionID)
    for (const [messageID, pending] of [...this.pending]) {
      if (pending.sessionID !== sessionID) continue
      this.pending.delete(messageID)
      void this.publish(sessionID, messageID, "none")
    }
    // The revert event names only its target message and not which later messages it removed,
    // so every record of the session is dropped rather than risk showing a reverted answer.
    await this.store.clearSession(sessionID)
  }

  private generation(sessionID: string): number {
    return this.generations.get(sessionID) ?? 0
  }

  private async publish(sessionID: string, messageID: string, status: RewriteStatus): Promise<void> {
    await this.safely(() => this.deps.publishRewrite(sessionID, messageID, status))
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
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
