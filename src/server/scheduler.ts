export interface Job {
  sessionID: string
  key: string
  /** When true, a job already running for the session is aborted in favor of this one. */
  supersede: boolean
  run: (signal: AbortSignal) => Promise<void>
  /** Called when a later job replaces this one before it started. */
  onDropped?: () => void
}

interface Slot {
  running?: { key: string; controller: AbortController }
  waiting?: Job
}

/** One running job per session, one waiting job per session, and a global cap on running jobs. */
export class Scheduler {
  private readonly slots = new Map<string, Slot>()
  private readonly queue: string[] = []
  private active = 0
  private closed = false

  constructor(
    private readonly concurrency = 1,
    private readonly onError: (error: unknown) => void = () => {},
  ) {}

  submit(job: Job): void {
    if (this.closed) return
    const slot = this.slots.get(job.sessionID) ?? {}
    this.slots.set(job.sessionID, slot)
    if (slot.waiting) {
      slot.waiting.onDropped?.()
      this.unqueue(job.sessionID)
    }
    slot.waiting = job
    this.queue.push(job.sessionID)
    if (job.supersede) slot.running?.controller.abort()
    this.pump()
  }

  /** Aborts the session's running job and discards its waiting job without calling `onDropped`. */
  cancelSession(sessionID: string): void {
    const slot = this.slots.get(sessionID)
    if (!slot) return
    slot.running?.controller.abort()
    if (slot.waiting) {
      slot.waiting = undefined
      this.unqueue(sessionID)
    }
    this.collect(sessionID)
  }

  cancelAll(): void {
    for (const sessionID of [...this.slots.keys()]) this.cancelSession(sessionID)
  }

  close(): void {
    this.closed = true
    this.cancelAll()
  }

  stats(): { running: number; waiting: number } {
    return { running: this.active, waiting: this.queue.length }
  }

  private pump(): void {
    while (this.active < this.concurrency) {
      const index = this.queue.findIndex((sessionID) => !this.slots.get(sessionID)?.running)
      if (index < 0) return
      const [sessionID] = this.queue.splice(index, 1)
      if (sessionID === undefined) return
      const slot = this.slots.get(sessionID)
      const job = slot?.waiting
      if (!slot || !job) continue
      slot.waiting = undefined
      this.start(sessionID, slot, job)
    }
  }

  private start(sessionID: string, slot: Slot, job: Job): void {
    const controller = new AbortController()
    slot.running = { key: job.key, controller }
    this.active++
    void job
      .run(controller.signal)
      .catch((error: unknown) => this.onError(error))
      .finally(() => {
        this.active--
        slot.running = undefined
        this.collect(sessionID)
        this.pump()
      })
  }

  private unqueue(sessionID: string): void {
    const index = this.queue.indexOf(sessionID)
    if (index >= 0) this.queue.splice(index, 1)
  }

  private collect(sessionID: string): void {
    const slot = this.slots.get(sessionID)
    if (slot && !slot.running && !slot.waiting) this.slots.delete(sessionID)
  }
}
