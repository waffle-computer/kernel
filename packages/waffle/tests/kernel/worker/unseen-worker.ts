/// <reference lib="webworker" />
/** The real script of a Worker, in a browser that gives it other Web Locks than the page has. */
import { FakeLocks } from "../../../../../tools/waffle-sim/origin/locks.ts"

/** The script is there and can be told what to do. */
export const LOADED = "loaded"
if (!Bun.isMainThread) {
  Object.assign(navigator, { locks: new FakeLocks(), storage: { getDirectory: async () => ({}) } })
  const load = async ({ data }: MessageEvent<string>): Promise<void> => {
    await import(data)
    postMessage(LOADED)
  }
  addEventListener("message", load, { once: true })
}
