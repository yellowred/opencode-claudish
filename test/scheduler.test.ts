import { describe, expect, it } from "vitest"
import { Scheduler, type Job } from "../src/server/scheduler.js"
import { deferred, flush } from "./helpers.js"

function job(sessionID: string, key: string, run: Job["run"], extra: Partial<Job> = {}): Job {
  return { sessionID, key, supersede: true, run, ...extra }
}

describe("Scheduler", () => {
  it("replaces the waiting job of a session with a newer one", async () => {
    const scheduler = new Scheduler(1)
    const gate = deferred<void>()
    const ran: string[] = []
    const dropped: string[] = []
    scheduler.submit(job("s", "first", () => gate.promise.then(() => void ran.push("first")), { supersede: false }))
    scheduler.submit(job("s", "second", async () => void ran.push("second"), { supersede: false, onDropped: () => dropped.push("second") }))
    scheduler.submit(job("s", "third", async () => void ran.push("third"), { supersede: false }))
    gate.resolve()
    await flush()
    expect(ran).toEqual(["first", "third"])
    expect(dropped).toEqual(["second"])
  })

  it("aborts the running job when a superseding job arrives", async () => {
    const scheduler = new Scheduler(1)
    const signals: AbortSignal[] = []
    const gate = deferred<void>()
    scheduler.submit(job("s", "old", async (signal) => {
      signals.push(signal)
      await gate.promise
    }))
    await flush()
    const ran: string[] = []
    scheduler.submit(job("s", "new", async () => void ran.push("new")))
    expect(signals[0]?.aborted).toBe(true)
    expect(ran).toEqual([])
    gate.resolve()
    await flush()
    expect(ran).toEqual(["new"])
  })

  it("leaves the running job alone when the newer job does not supersede", async () => {
    const scheduler = new Scheduler(1)
    let signal: AbortSignal | undefined
    const gate = deferred<void>()
    scheduler.submit(job("s", "old", async (s) => {
      signal = s
      await gate.promise
    }))
    await flush()
    scheduler.submit(job("s", "new", async () => {}, { supersede: false }))
    expect(signal?.aborted).toBe(false)
    gate.resolve()
  })

  it("runs at most one job at a time across sessions", async () => {
    const scheduler = new Scheduler(1)
    let concurrent = 0
    let peak = 0
    const gates = [deferred<void>(), deferred<void>(), deferred<void>()]
    const done: string[] = []
    ;["a", "b", "c"].forEach((session, index) => {
      scheduler.submit(job(session, session, async () => {
        concurrent++
        peak = Math.max(peak, concurrent)
        await gates[index]?.promise
        concurrent--
        done.push(session)
      }))
    })
    await flush()
    expect(scheduler.stats()).toEqual({ running: 1, waiting: 2 })
    for (const gate of gates) {
      gate.resolve()
      await flush()
    }
    expect(peak).toBe(1)
    expect(done).toEqual(["a", "b", "c"])
  })

  it("lets a session with no running job start while another waits behind it", async () => {
    const scheduler = new Scheduler(2)
    const gateA = deferred<void>()
    const started: string[] = []
    scheduler.submit(job("a", "a1", async () => {
      started.push("a1")
      await gateA.promise
    }))
    scheduler.submit(job("a", "a2", async () => void started.push("a2"), { supersede: false }))
    scheduler.submit(job("b", "b1", async () => void started.push("b1")))
    await flush()
    expect(started).toEqual(["a1", "b1"])
    gateA.resolve()
    await flush()
    expect(started).toEqual(["a1", "b1", "a2"])
  })

  it("cancelSession aborts the running job and discards the waiting one", async () => {
    const scheduler = new Scheduler(1)
    let signal: AbortSignal | undefined
    const gate = deferred<void>()
    const ran: string[] = []
    scheduler.submit(job("s", "run", async (s) => {
      signal = s
      await gate.promise
    }, { supersede: false }))
    await flush()
    scheduler.submit(job("s", "wait", async () => void ran.push("wait"), { supersede: false }))
    scheduler.cancelSession("s")
    expect(signal?.aborted).toBe(true)
    gate.resolve()
    await flush()
    expect(ran).toEqual([])
  })

  it("close cancels everything and rejects later submissions", async () => {
    const scheduler = new Scheduler(1)
    const ran: string[] = []
    scheduler.close()
    scheduler.submit(job("s", "late", async () => void ran.push("late")))
    await flush()
    expect(ran).toEqual([])
  })

  it("reports a job that throws and keeps scheduling", async () => {
    const errors: unknown[] = []
    const scheduler = new Scheduler(1, (error) => errors.push(error))
    const ran: string[] = []
    scheduler.submit(job("s", "bad", async () => {
      throw new Error("boom")
    }, { supersede: false }))
    scheduler.submit(job("t", "good", async () => void ran.push("good")))
    await flush()
    expect(errors).toHaveLength(1)
    expect(ran).toEqual(["good"])
  })
})
