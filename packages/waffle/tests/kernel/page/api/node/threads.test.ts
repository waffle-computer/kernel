/** The end of a runtime waits for its threads, but not for ever. */
import { afterEach, expect, test } from "bun:test"
import { LockTable } from "../../../../../kernel/node/locks.ts"
import { Threads } from "../../../../../kernel/node/threads.ts"
import type { HostWorker } from "../../../../../kernel/node/thread.ts"

const SOON_MS = 20
/** It never stops by itself. */
const BUSY = new URL("data:text/javascript,setInterval(()=>{},1000)")
let worker: Worker | undefined
afterEach(() => worker?.terminate())

test("whoever waits for the end hears of it when the last thread has ended", async () => {
  const threads = new Threads(new LockTable().ask)
  worker = threads.start(BUSY)
  let isGone = false
  void (worker as HostWorker).exited.then(() => (isGone = true))
  worker.terminate()
  expect(await threads.ended()).toBe(0)
  expect(isGone).toBe(true)
})
test("a thread that doesn't end is counted after some time", async () => {
  const threads = new Threads(new LockTable().ask)
  worker = threads.start(BUSY)
  expect(await threads.ended(SOON_MS)).toBe(1)
})
