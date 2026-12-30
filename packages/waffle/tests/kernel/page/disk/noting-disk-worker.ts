/// <reference lib="webworker" />
/** The real script of a disk Worker, in a browser that notes what it is asked for. */
import type { Locks } from "../../../../store/disk/web-locks.ts"

/** Told to whoever started it, in order. */
export const Noted = {
  READY: "can be told what to do",
  FOLDER: "asked for the site's folder",
  ANSWER: "has the site's folder",
  LOCK: "asked for a lock",
} as const
export type Noted = (typeof Noted)[keyof typeof Noted]
const note = (what: Noted): void => postMessage(what)
/** Whoever doesn't wait for the folder has asked for more by then. */
const ANSWER_MS = 20

const storage = {
  async getDirectory(): Promise<object> {
    note(Noted.FOLDER)
    await Bun.sleep(ANSWER_MS)
    note(Noted.ANSWER)
    return {}
  },
}
const locks: Locks = {
  // All are free. So this is no Worker of the page that has asked for it, and that is where it stops.
  async request<T>(
    name: string,
    _: LockOptions,
    use: (lock: Lock | null) => T,
  ): Promise<Awaited<T>> {
    note(Noted.LOCK)
    return await use({ name, mode: "shared" })
  },
}
if (!Bun.isMainThread) {
  Object.assign(navigator, { storage, locks })
  const { receiveDisk } = await import("../../../../kernel/page/own/receive-disk.ts")
  addEventListener("message", receiveDisk)
  note(Noted.READY)
}
