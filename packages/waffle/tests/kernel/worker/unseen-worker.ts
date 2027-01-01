/// <reference lib="webworker" />
/** The real script of a Worker, in a browser that gives it other Web Locks than the page has. */
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import { FakeLocks } from "../../../../../tools/waffle-sim/origin/locks.ts"

/** What its setup says of its locks. Somebody else has them first. */
export const OWN = { lockName: "its own", life: "page" }
const BUSY = [OWN.lockName, lifeLock(OWN.life)]
/** Somebody else lets go of them. */
export const FREE = "free"
/** The script is there and can be told what to do. */
export const LOADED = "loaded"
export const ADAPTER = new URL("./noted-adapter.ts", import.meta.url).href
/**
 * Asks what the script has done by now. A Worker with a port gets this there, behind the program that it is to run. By the time it comes
 * to a message, everything that the one before could begin at once is done. A program first has to get its adapter, which is there
 * already, so this asks for the same one before it answers.
 */
export const LOOK = "look"
export interface Done {
  /** It has asked for so many locks. */
  readonly locks: number
}
if (!Bun.isMainThread) {
  const locks = new FakeLocks()
  const others = Promise.withResolvers<void>()
  for (const name of BUSY) void locks.request(name, {}, () => others.promise)
  Object.assign(navigator, { locks, storage: { getDirectory: async () => ({}) } })
  const look = async (): Promise<void> => {
    await import(ADAPTER)
    postMessage({ locks: locks.requested.length - BUSY.length } satisfies Done)
  }
  const answer = (event: MessageEvent<unknown>): void => {
    if (event.data !== LOOK && event.data !== FREE) return
    event.stopImmediatePropagation()
    if (event.data === FREE) return others.resolve()
    void look()
  }
  // The script's own listeners come behind these.
  addEventListener("message", answer)
  addEventListener("message", ({ data }: MessageEvent<{ readonly port?: MessagePort }>) =>
    data.port?.addEventListener("message", answer),
  )
  const load = ({ data }: MessageEvent<string>): void =>
    void Promise.all([data, ADAPTER].map((url) => import(url))).then(() => postMessage(LOADED))
  addEventListener("message", load, { once: true })
}
