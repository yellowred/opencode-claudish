import { expect } from "vitest"
import { ProviderError } from "../src/server/provider.js"

export const SECRET = "sk-test-DO-NOT-LEAK-7f3a9"

export type Respond = (url: string, init: RequestInit) => Promise<Response>

export const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(typeof body === "string" ? body : JSON.stringify(body), { status }))

/** A fetch that answers only by rejecting when its signal aborts. */
export const waiting: Respond = (_url, init) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
  })

export const request = (text = "hello", signal = new AbortController().signal) => ({ text, system: "sys", model: "m1", signal })

export const failure = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(ProviderError)
  return error as ProviderError
}
