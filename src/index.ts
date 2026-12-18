import { readFile } from "node:fs/promises"
import { Plugin } from "@opencode/plugin"
import { parseGetRewriteInput, parseOverridePatch } from "./protocol.js"
import { Claudish } from "./rpc.js"
import { SUBSCRIBED_EVENT_TYPES } from "./server/events.js"
import { OllamaProvider } from "./server/ollama.js"
import { StubProvider } from "./server/provider.js"
import { ContextQuestionSource } from "./server/question.js"
import { Service } from "./server/service.js"
import { Store, type KeyValue } from "./server/store.js"
import {
  AuthoritativeTextSource,
  BufferedTextSource,
  FallbackTextSource,
  fetcherFromContext,
  probeMessageFetcher,
  type TextSource,
} from "./server/text.js"

export default Plugin.define({
  id: "claudish",
  async setup(ctx) {
    const log = (message: string) => console.warn(message)
    const store = new Store(ctx.storage as KeyValue, log)
    const buffered = new BufferedTextSource()
    const messageGet = probeMessageFetcher(ctx.session)
    // session.context lists the whole model context, so it is only consulted when the buffer has no text.
    const fromContext = fetcherFromContext((sessionID) => ctx.session.context({ sessionID }))
    const text: TextSource = new FallbackTextSource([
      ...(messageGet ? [new AuthoritativeTextSource(messageGet)] : []),
      buffered,
      new AuthoritativeTextSource(fromContext),
    ])

    const readContext = (sessionID: string) => ctx.session.context({ sessionID })

    const abort = new AbortController()
    let events: { emit: (name: "rewriteUpdated" | "stateUpdated", data: Record<string, unknown>) => Promise<void> } | undefined

    const service = new Service({
      store,
      text,
      feed: buffered,
      options: ctx.options,
      location: ctx.location.directory,
      question: new ContextQuestionSource(readContext),
      readFile: (path) => readFile(path, "utf8").catch(() => undefined),
      provider: (id, settings) => {
        if (id === "stub") return new StubProvider()
        if (id === "ollama") return new OllamaProvider({ baseUrl: settings.ollamaUrl, timeoutMs: settings.timeoutMs })
        return undefined
      },
      publishRewrite: (sessionID, messageID, status, detail) =>
        events?.emit("rewriteUpdated", { sessionID, messageID, status, ...detail }),
      publishState: () => events?.emit("stateUpdated", {}),
      log,
    })
    await service.init()
    service.startPolling()

    const registration = await ctx.rpc.register(Claudish, {
      getState: async () => service.getFreshState(),
      setOverride: async (input, rpc) => {
        const parsed = parseOverridePatch(input)
        if (!parsed.ok) return rpc.error("invalid_argument", parsed.message, { field: parsed.field })
        return service.setOverride(parsed.value)
      },
      resetOverrides: async () => service.resetOverrides(),
      getRewrite: async (input, rpc) => {
        const parsed = parseGetRewriteInput(input)
        if (!parsed.ok) return rpc.error("invalid_argument", parsed.message, { field: parsed.field })
        return service.getRewrite(parsed.value)
      },
    })
    events = registration.events

    const pump = (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: [...SUBSCRIBED_EVENT_TYPES], signal: abort.signal })) {
          await service.handleEvent(event).catch((error: unknown) => log(`claudish: event handling failed: ${String(error)}`))
        }
      } catch (error) {
        if (!abort.signal.aborted) log(`claudish: event subscription ended: ${String(error)}`)
      }
    })()

    return async () => {
      abort.abort()
      service.dispose()
      await registration.dispose()
      await pump
    }
  },
})
