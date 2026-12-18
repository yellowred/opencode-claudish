import { describe, expect, it } from "vitest"
import { Deduper, isUsableFinish, normalizeEvent, SUBSCRIBED_EVENT_TYPES } from "../src/server/events.js"
import { stepEnded, textEnded } from "./helpers.js"

describe("normalizeEvent", () => {
  it("maps step-ended to the plugin vocabulary", () => {
    expect(normalizeEvent(stepEnded("ses_1", "msg_1", "tool-calls"))).toEqual({
      kind: "stepEnded",
      sessionID: "ses_1",
      assistantMessageID: "msg_1",
      finish: "tool-calls",
    })
  })

  it("maps text-ended with its ordinal", () => {
    expect(normalizeEvent(textEnded("ses_1", "msg_1", 2, "hi"))).toEqual({
      kind: "textEnded",
      sessionID: "ses_1",
      assistantMessageID: "msg_1",
      ordinal: 2,
      text: "hi",
    })
  })

  it("maps session-level events", () => {
    expect(normalizeEvent({ type: "session.deleted", data: { sessionID: "s" } })).toEqual({
      kind: "sessionDeleted",
      sessionID: "s",
    })
    expect(normalizeEvent({ type: "session.revert.committed", data: { sessionID: "s", to: "m" } })).toEqual({
      kind: "revertCommitted",
      sessionID: "s",
    })
    expect(normalizeEvent({ type: "session.execution.interrupted", data: { sessionID: "s", reason: "user" } })).toEqual({
      kind: "interrupted",
      sessionID: "s",
    })
    expect(normalizeEvent({ type: "session.step.failed", data: { sessionID: "s", assistantMessageID: "m" } })).toEqual({
      kind: "stepFailed",
      sessionID: "s",
      assistantMessageID: "m",
    })
  })

  it("leaves a missing or unparseable finish undefined", () => {
    for (const data of [{ sessionID: "s", assistantMessageID: "m" }, { sessionID: "s", assistantMessageID: "m", finish: 3 }, { sessionID: "s", assistantMessageID: "m", finish: "" }]) {
      expect(normalizeEvent({ type: "session.step.ended", data })).toEqual({ kind: "stepEnded", sessionID: "s", assistantMessageID: "m", finish: undefined })
    }
  })

  it("ignores unknown types and malformed payloads", () => {
    expect(normalizeEvent({ type: "session.created", data: { sessionID: "s" } })).toBeUndefined()
    expect(normalizeEvent({ type: "session.step.ended", data: { sessionID: "s" } })).toBeUndefined()
    expect(normalizeEvent({ type: "session.step.ended", data: null })).toBeUndefined()
    expect(normalizeEvent({ type: "session.step.ended" })).toBeUndefined()
    expect(normalizeEvent({ type: "session.text.ended", data: { sessionID: "s", assistantMessageID: "m", text: "x" } })).toBeUndefined()
  })

  it("subscribes to the step-ended generation only, not message.updated", () => {
    expect(SUBSCRIBED_EVENT_TYPES).toContain("session.step.ended")
    expect(SUBSCRIBED_EVENT_TYPES.some((type) => type.startsWith("message."))).toBe(false)
  })
})

describe("isUsableFinish", () => {
  it.each(["error", "content-filter", "length"])("rejects %s", (finish) => {
    expect(isUsableFinish(finish)).toBe(false)
  })
  it.each(["stop", "tool-calls", "unknown"])("accepts %s", (finish) => {
    expect(isUsableFinish(finish)).toBe(true)
  })
})

describe("Deduper", () => {
  it("reports a first sighting once", () => {
    const dedupe = new Deduper()
    expect(dedupe.firstSighting("m1")).toBe(true)
    expect(dedupe.firstSighting("m1")).toBe(false)
    expect(dedupe.firstSighting("m2")).toBe(true)
  })

  it("forgets the oldest id beyond its capacity", () => {
    const dedupe = new Deduper(2)
    dedupe.firstSighting("a")
    dedupe.firstSighting("b")
    dedupe.firstSighting("c")
    expect(dedupe.firstSighting("a")).toBe(true)
  })
})
