/** How a page lets others have the volume of a disk Worker that it has ended, whatever the browser makes of that. */
import { expect, test } from "bun:test"
import { FakeLocks } from "../../../../../../tools/waffle-sim/origin/locks.ts"
import { stuckVolume } from "../../../../kernel/page/stuck-volume.ts"
import { holdLock } from "../../../../store/disk/web-locks.ts"

const LIFE = "disk:mine"
const VOLUME = "volume:one"
const WORKER = "worker"
const NEVER = new Promise<never>(() => {})
/** Longer than any end waits for a browser. */
const LATEST_MS = 10_000

/** A browser in which the page's disk Worker has both locks, until `ends` says that it is gone. */
function browserWith(ends: Promise<void>, query?: () => Promise<LockManagerSnapshot>) {
  const holders = new Map([LIFE, VOLUME].map((name) => [name, WORKER]))
  const stolen: string[] = []
  let waiting = 0
  let looks = 0
  const gone = ends.then(() => holders.clear())
  const untilFree = async (signal: AbortSignal | undefined): Promise<void> => {
    waiting++
    const ended = Promise.withResolvers<never>()
    signal?.addEventListener("abort", () => ended.reject(signal.reason), { once: true })
    await Promise.race([gone, ended.promise]).finally(() => waiting--)
  }
  const request = async (name: string, options: LockOptions, use: () => unknown) => {
    if (options.steal) stolen.push(name)
    else if (holders.has(name)) await untilFree(options.signal)
    return use()
  }
  const held = async (): Promise<LockManagerSnapshot> => ({
    held: Array.from(holders, ([name, clientId]) => ({ name, clientId })),
  })
  return {
    stolen,
    waits: () => waiting,
    looks: () => looks,
    locks: { request, query: () => (looks++, (query ?? held)()) } as unknown as LockManager,
  }
}
const volumeIn = (locks: LockManager) => stuckVolume({ name: "one", life: "mine" }, locks)

test("a Worker that the browser ends in a moment is waited for. Nothing is taken from anybody, and nobody asks who has which lock", async () => {
  const { promise, resolve } = Promise.withResolvers<void>()
  const { locks, stolen, waits, looks } = browserWith(promise)
  let isFree = false
  const freeing = volumeIn(locks)
    .free()
    .then(() => (isFree = true))
  await Bun.sleep(20)
  expect([isFree, waits()]).toEqual([false, 1])
  resolve()
  await freeing
  // At that question Chromium ends the pages that it keeps for going back.
  expect([stolen, looks()]).toEqual([[], 0])
})
test("a page that follows and has no time when that Worker ends doesn't hold up the end", async () => {
  const locks = new FakeLocks()
  await holdLock(locks.manager(WORKER), LIFE)
  const goOn = Promise.withResolvers<void>()
  void locks.manager("follower").request(LIFE, { mode: "shared" }, () => goOn.promise)
  const freeing = volumeIn(locks.manager("page") as LockManager).free()
  await locks.whenQueued(LIFE)
  locks.exit(WORKER)
  await freeing
  expect([locks.holder(LIFE), locks.queries]).toEqual(["follower", 0])
  goOn.resolve()
})
test(
  "the volume is taken from a Worker that the browser lets go on, and no request for its lock stays behind",
  async () => {
    const { locks, stolen, waits } = browserWith(NEVER)
    await volumeIn(locks).free()
    expect(stolen).toEqual([VOLUME])
    expect(waits()).toBe(0)
  },
  LATEST_MS,
)
test.each([
  { how: "says nothing", query: () => NEVER },
  { how: "refuses", query: () => Promise.reject(new Error("no locks")) },
])(
  "nobody waits for good for a browser that $how",
  async ({ query }) => {
    const { locks, stolen } = browserWith(NEVER, query)
    await volumeIn(locks).free()
    expect(stolen).toEqual([])
  },
  LATEST_MS,
)
