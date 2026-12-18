import type { OpenCodeClient } from "@opencode/client"
import { describe, expect, it } from "vitest"
import type { NoticeToast } from "../src/core/notices.js"
import { createModel, type Model, type NoticeOptions } from "../src/tui/model.js"
import { resolveSettings } from "../src/server/settings.js"
import type { RewriteEvent } from "../src/protocol.js"
import { flush } from "./helpers.js"

interface Registration {
  name: string
  handler: (event: unknown) => unknown
  active: boolean
}

/** Delivers events like the host: a handler that throws stops receiving. */
function fakeHost() {
  const registrations: Registration[] = []
  let enabled = true
  let rewriteView: unknown = { status: "failed", messageID: "m", reason: "old failure", provider: "ollama", model: "gemma" }
  const rpc = {
    getState: async () => resolveSettings({ enabled }, {}),
    getRewrite: async () => rewriteView,
    setOverride: async () => resolveSettings({ enabled }, {}),
    resetOverrides: async () => resolveSettings({ enabled }, {}),
    events: {
      on: (name: string, handler: (event: unknown) => unknown, options?: { signal?: AbortSignal }) => {
        const registration = { name, handler, active: true }
        registrations.push(registration)
        options?.signal?.addEventListener("abort", () => (registration.active = false))
        return () => (registration.active = false)
      },
    },
  }
  const client = { rpc: () => rpc } as unknown as OpenCodeClient
  const emit = async (name: string, data: unknown, directory?: string) => {
    const event = { type: `rpc.claudish.${name}`, location: directory === undefined ? undefined : { directory }, data }
    for (const registration of registrations) {
      if (!registration.active || registration.name !== name) continue
      try {
        await registration.handler(event)
      } catch {
        registration.active = false
      }
    }
  }
  return {
    client,
    emit,
    setEnabled: (value: boolean) => void (enabled = value),
    setRewriteView: (value: unknown) => void (rewriteView = value),
  }
}

const failure = (overrides: Partial<RewriteEvent> = {}): RewriteEvent => ({
  sessionID: "s1",
  messageID: "m1",
  status: "failed",
  kind: "unreachable",
  reason: "the rewrite provider could not be reached",
  provider: "ollama",
  model: "gemma",
  ...overrides,
})

function tui(host: ReturnType<typeof fakeHost>, options: Partial<NoticeOptions> = {}) {
  const toasts: NoticeToast[] = []
  const clock = { now: 0 }
  const model: Model = createModel(host.client, {
    panelOpen: () => false,
    toast: (toast) => void toasts.push(toast),
    now: () => clock.now,
    ...options,
  })
  return { model, toasts, clock }
}

describe("TUI failure notices", () => {
  it("toasts once for five unreachable failures across three sessions", async () => {
    const host = fakeHost()
    const { toasts } = tui(host)
    await flush()
    for (const sessionID of ["s1", "s2", "s3", "s1", "s2"]) await host.emit("rewriteUpdated", failure({ sessionID }))
    expect(toasts).toHaveLength(1)
    expect(toasts[0]?.message).toContain("ollama · gemma")
  })

  it("toasts again after a success only once the ten-minute floor has passed", async () => {
    const host = fakeHost()
    const { toasts, clock } = tui(host)
    await flush()
    await host.emit("rewriteUpdated", failure())
    await host.emit("rewriteUpdated", failure({ status: "ready" }))
    clock.now = 60_000
    await host.emit("rewriteUpdated", failure())
    expect(toasts).toHaveLength(1)
    await host.emit("rewriteUpdated", failure({ status: "ready" }))
    clock.now = 11 * 60_000
    await host.emit("rewriteUpdated", failure())
    expect(toasts).toHaveLength(2)
  })

  it("toasts for each missing model", async () => {
    const host = fakeHost()
    const { toasts } = tui(host)
    await flush()
    await host.emit("rewriteUpdated", failure({ kind: "model_missing", model: "a", reason: "the model a is not pulled; run: ollama pull a" }))
    await host.emit("rewriteUpdated", failure({ kind: "model_missing", model: "b", reason: "the model b is not pulled; run: ollama pull b" }))
    expect(toasts).toHaveLength(2)
  })

  it("stays silent while the panel is open and for the same failure after it closes", async () => {
    const host = fakeHost()
    let open = true
    const { toasts, model } = tui(host, { panelOpen: () => open })
    await flush()
    await host.emit("rewriteUpdated", failure())
    open = false
    await host.emit("rewriteUpdated", failure())
    expect(toasts).toHaveLength(0)
    expect(model.noticeCounters()).toMatchObject({ suppressedPanelOpen: 1, suppressedSame: 1 })
  })

  it("suppresses failures while off and announces the first one after turning on", async () => {
    const host = fakeHost()
    const { toasts, model } = tui(host)
    await flush()
    host.setEnabled(false)
    await host.emit("stateUpdated", {})
    await flush()
    await host.emit("rewriteUpdated", failure())
    expect(toasts).toHaveLength(0)
    expect(model.noticeCounters().suppressedDisabled).toBe(1)
    host.setEnabled(true)
    await host.emit("stateUpdated", {})
    await flush()
    await host.emit("rewriteUpdated", failure())
    expect(toasts).toHaveLength(1)
  })

  it("ignores another location's events", async () => {
    const host = fakeHost()
    const { toasts, model } = tui(host, { location: "/work/a" })
    await flush()
    await host.emit("rewriteUpdated", failure(), "/work/b")
    expect(toasts).toHaveLength(0)
    expect(model.noticeCounters().ignoredOtherLocation).toBe(1)
    await host.emit("rewriteUpdated", failure(), "/work/a")
    expect(toasts).toHaveLength(1)
  })

  it("keeps the panel's invalidations when toast.show throws", async () => {
    const host = fakeHost()
    const { model } = tui(host, {
      toast: () => {
        throw new Error("renderer gone")
      },
    })
    await flush()
    await host.emit("rewriteUpdated", failure())
    await host.emit("rewriteUpdated", failure({ status: "ready" }))
    await host.emit("rewriteUpdated", failure({ model: "other" }))
    expect(model.invalidations()).toBe(3)
    expect(model.noticeCounters()).toMatchObject({ shown: 2, noticeErrors: 2 })
  })

  it("shrugs off an unreadable event payload", async () => {
    const host = fakeHost()
    const { toasts, model } = tui(host)
    await flush()
    await host.emit("rewriteUpdated", "garbage")
    await host.emit("rewriteUpdated", null)
    await host.emit("rewriteUpdated", failure())
    expect(toasts).toHaveLength(1)
    expect(model.invalidations()).toBe(3)
  })

  it("gives each of two TUI models on one event source its own notice", async () => {
    const host = fakeHost()
    const first = tui(host)
    const second = tui(host)
    await flush()
    await host.emit("rewriteUpdated", failure())
    expect(first.toasts).toHaveLength(1)
    expect(second.toasts).toHaveLength(1)
  })

  it("never toasts from an RPC response", async () => {
    const host = fakeHost()
    const { toasts, model } = tui(host)
    await flush()
    expect(await model.fetchRewrite("s1")).toMatchObject({ status: "failed" })
    host.setRewriteView({ status: "skipped", kind: "no_model", reason: "x" })
    await model.fetchRewrite("s1", true)
    await model.setEnabled(true)
    expect(toasts).toHaveLength(0)
  })

  it("registers no notice handler without notice options", async () => {
    const host = fakeHost()
    const model = createModel(host.client)
    await flush()
    await host.emit("rewriteUpdated", failure())
    expect(model.invalidations()).toBe(1)
  })
})
