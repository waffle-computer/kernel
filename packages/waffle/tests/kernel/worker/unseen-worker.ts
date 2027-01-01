/// <reference lib="webworker" />
/** The real script of a Worker, in a browser that gives it other Web Locks than the page has. */
import { FakeLocks } from "../../../../../tools/waffle-sim/origin/locks.ts"

/** The script is there and can be told what to do. */
export const LOADED = "loaded"
export const ADAPTER = new URL("./noted-adapter.ts", import.meta.url).href
/**
 * Asks what the script has done by now. A Worker with a port gets this there, behind the program that it is to run. By the time it comes
 * to a message, everything that the one before could begin at once is done.
 */
export const LOOK = "look"
export interface Done {
  /** It has asked for so many locks. */
  readonly locks: number
}
if (!Bun.isMainThread) {
  const locks = new FakeLocks()
  Object.assign(navigator, { locks, storage: { getDirectory: async () => ({}) } })
  const answer = (event: MessageEvent<unknown>): void => {
    if (event.data !== LOOK) return
    event.stopImmediatePropagation()
    postMessage({ locks: locks.requested.length } satisfies Done)
  }
  // The script's own listeners come behind these.
  addEventListener("message", answer)
  addEventListener("message", ({ data }: MessageEvent<{ readonly port?: MessagePort }>) =>
    data.port?.addEventListener("message", answer),
  )
  // A program that begins has its adapter at once then, and not only when that is loaded.
  const load = ({ data }: MessageEvent<string>): void =>
    void Promise.all([data, ADAPTER].map((url) => import(url))).then(() => postMessage(LOADED))
  addEventListener("message", load, { once: true })
}
