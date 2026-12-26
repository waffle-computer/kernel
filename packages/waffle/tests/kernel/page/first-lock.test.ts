/** The page asks for its lock before it loads anything, and has it no longer than its start goes on. The browser and the server are played. */
import { afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test"
import { System, type SystemOptions } from "../../../kernel/page/system.ts"
import type { Locks } from "../../../store/disk/web-locks.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../helpers/test-worker.ts"
import { PlayedLocks, PlayedWorker } from "./played.ts"

const PAGE = "page-one"
const QUIET_MS = 20
/** Longer than the played server takes for anything. */
const SLOW_LOCK_MS = 50
/** The page asks again after 50 ms. */
const LONG_PAUSES_MS = 200
const NONE: readonly string[] = []

const workers: PlayedWorker[] = []
class StartedWorker extends PlayedWorker {
  constructor() {
    super()
    workers.push(this)
  }
}
let list: PromiseWithResolvers<Response>
let fetches: Mock<typeof fetch>
useGlobalWorkerRestore(afterEach)
beforeEach(() => {
  workers.length = 0
  list = Promise.withResolvers()
  const answer = async (): Promise<Response> => list.promise
  fetches = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(answer, { preconnect: () => {} }),
  )
  swapGlobalWorker(StartedWorker)
})
afterEach(() => fetches.mockRestore())

const sendList = (): void => list.resolve(Response.json({ programs: [] }))
const until = async (isTrue: () => boolean): Promise<void> => {
  while (!isTrue()) await Bun.sleep(1)
}
/** The system, or why it didn't start. */
const boot = (options: SystemOptions): Promise<unknown> =>
  System.boot({ name: PAGE, ...options }).catch((error: unknown) => error)
const heldIn = (locks: PlayedLocks): readonly string[] => Array.from(locks.held)

test("the page has its lock while the server hasn't sent anything yet, and keeps it until its end", async () => {
  const locks = new PlayedLocks()
  const booting = boot({ locks })
  await Bun.sleep(QUIET_MS)
  expect(heldIn(locks)).toEqual([PAGE])
  sendList()
  await until(() => workers.length > 0)
  workers[0]!.onmessage!({ data: { ready: true } })
  const system = (await booting) as System
  expect(heldIn(locks)).toContain(PAGE)
  await system.stop()
  expect(heldIn(locks)).not.toContain(PAGE)
})
test("a start whose files don't load has no lock any more when it says so", async () => {
  const locks = new PlayedLocks()
  const booting = boot({ locks })
  await until(() => locks.held.has(PAGE))
  list.resolve(new Response("", { status: 404 }))
  expect(String(await booting)).toContain("manifest.json")
  expect(heldIn(locks)).toEqual(NONE)
})
test("a start that is stopped while it loads has no lock any more when it says so", async () => {
  const locks = new PlayedLocks()
  const stop = new AbortController()
  const booting = boot({ locks, signal: stop.signal })
  await until(() => locks.held.has(PAGE))
  stop.abort("not now")
  expect(await booting).toBe("not now")
  expect(heldIn(locks)).toEqual(NONE)
})
test("a browser that gives the lock only after the start was stopped gets it back at once", async () => {
  const locks = new PlayedLocks(SLOW_LOCK_MS)
  const stop = new AbortController()
  const booting = boot({ locks, signal: stop.signal })
  stop.abort("not now")
  expect(await booting).toBe("not now")
  await Bun.sleep(2 * SLOW_LOCK_MS)
  expect(heldIn(locks)).toEqual(NONE)
})
test("a start that waits for its lock longer than for its files makes no Worker before that", async () => {
  const locks = new PlayedLocks(SLOW_LOCK_MS)
  sendList()
  const stop = new AbortController()
  const booting = boot({ locks, signal: stop.signal })
  await until(() => workers.length > 0)
  expect(heldIn(locks)).toContain(PAGE)
  stop.abort("not now")
  expect(await booting).toBe("not now")
})
test("a browser that refuses the lock while the page loads is heard once, by the start", async () => {
  const unheard: unknown[] = []
  const hear = (reason: unknown): void => void unheard.push(reason)
  process.on("unhandledRejection", hear)
  const refused = new DOMException("this page may have no locks", "SecurityError")
  const locks: Locks = { request: () => Promise.reject(refused) }
  const booting = boot({ locks })
  await Bun.sleep(QUIET_MS)
  sendList()
  expect(await booting).toBe(refused)
  await Bun.sleep(QUIET_MS)
  process.off("unhandledRejection", hear)
  expect(unheard).toEqual([])
})
test("a browser that fails each request is asked no more once the start is over", async () => {
  let asked = 0
  const suspended = new DOMException("the page is suspended", "AbortError")
  const locks: Locks = {
    request: () => {
      asked++
      return Promise.reject(suspended)
    },
  }
  const stop = new AbortController()
  const booting = boot({ locks, signal: stop.signal })
  await until(() => asked > 1)
  stop.abort("not now")
  expect(await booting).toBe("not now")
  const before = asked
  await Bun.sleep(LONG_PAUSES_MS)
  expect(asked).toBe(before)
})
test("a start that is over before it begins asks for no lock", async () => {
  const locks = new PlayedLocks()
  const asking = spyOn(locks, "request")
  expect(await boot({ locks, signal: AbortSignal.abort("too late") })).toBe("too late")
  expect(asking).not.toHaveBeenCalled()
})
