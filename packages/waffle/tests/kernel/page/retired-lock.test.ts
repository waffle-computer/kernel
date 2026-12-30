import { afterAll, expect, spyOn, test } from "bun:test"
import { Caller } from "../../../kernel/core/shared-numbers.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { untilObserved } from "../../../testing/page-wait.ts"
import { DISK_OWNER, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { Head, LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import { Core } from "../core/builds.ts"
import { CheckedCore } from "../core/checked.ts"
import { coreFile } from "../core/files.ts"
import { transparent } from "../core/sim.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { createHost } from "../processes.ts"
import { chooseForFile } from "../scene.ts"
import { GONE, OTHER } from "../world.ts"
import { workerOn } from "./beside.ts"
import { pageStore, type PageStore } from "./page-store.ts"

const selected = await chooseForFile(afterAll)
const inRust = test.skipIf(selected === Core.TYPESCRIPT)
// CI runs page tests with the ordinary module. Use the instrumented copy on the
// same tables for the two cases that need to interrupt a compare and exchange.
const paused =
  selected === Core.RUST
    ? await WebAssembly.compile(await coreFile("checked/kernel.wasm"))
    : undefined
const FREE = 0
const RELEASE_LIMIT_MS = 3_000

test("the page returns a lock won after condemnation before reusing the number", async () => {
  const { page, files, core } = pageStore()
  const retiring = new LockKeeper(page, GONE)
  const { promise: gone, resolve } = Promise.withResolvers<void>()
  const release = core && spyOn(core.needed, "releaseFor")
  const worker = {
    terminate() {
      expect(retiring.tryTake()).toBe(false)
      expect(retiring.winOnceMore()).toBe(true)
      resolve()
    },
  } as unknown as Worker
  const result = await new Undertaker(page, files).condemn({ worker, number: GONE, gone })
  expect(result.held).toBe(false)
  expect(result.undone).toBe(0)
  if (release) expect(release).toHaveBeenCalledWith(GONE)
  const { kernel, jobs } = workerOn(page.memory, page.at, GONE, [])
  jobs.begin()
  expect(createHost(kernel, GONE)).toBeGreaterThanOrEqual(0)
})

test("the page returns every lock the retired Worker wins before it exits", async () => {
  const { page, files, words } = pageStore()
  const retiring = new LockKeeper(page, GONE)
  const { promise: gone, resolve } = Promise.withResolvers<void>()
  let won = false
  const worker = {
    terminate() {
      won = retiring.winOnceMore()
    },
  } as unknown as Worker
  const ending = new Undertaker(page, files).condemn({ worker, number: GONE, gone })
  const released = () =>
    untilObserved(
      async () => won && Atomics.load(words, Head.LOCK) === FREE,
      "release of the retired Worker's lock",
      RELEASE_LIMIT_MS,
    )
  try {
    for (let i = 0; i < 4; i++) {
      await released()
      expect(retiring.winOnceMore()).toBe(true)
    }
    await released()
  } finally {
    resolve()
    await ending
  }
})

inRust("only the page may return the retired generation's lock", async () => {
  const { page, core, words } = pageStore()
  const host = core!.needed
  const retiring = new LockKeeper(page, GONE)
  retiring.take()
  const first = words[Head.LOCK]!
  host.releaseFor(GONE)
  retiring.drop()
  page.condemn(GONE)
  await page.recover(GONE)
  await page.revive(GONE)
  page.condemn(GONE)
  // The same number in the previous generation must not match a later retirement.
  words[Head.LOCK] = first
  host.releaseFor(GONE)
  expect(words[Head.LOCK]).toBe(first)
  words[Head.LOCK] = FREE
  expect(retiring.winOnceMore()).toBe(true)
  const held = words[Head.LOCK]!
  expect(held).not.toBe(first)
  for (const owner of [OTHER, DISK_OWNER, DISK_OWNER + 1])
    host.withoutLock("release_retired", owner << Caller.SLOT_BITS, GONE)
  // Without the range check the last number wraps to the Worker holding the lock.
  for (const target of [PAGE_OWNER, DISK_OWNER, -1, GONE + PAGE_OWNER]) host.releaseFor(target)
  expect(words[Head.LOCK]).toBe(held)
  const undo = words[Head.UNDO]
  host.releaseFor(GONE)
  expect(words[Head.LOCK]).toBe(FREE)
  expect(words[Head.UNDO]).toBe(undo)
  const next = new LockKeeper(page, OTHER)
  next.take()
  host.releaseFor(GONE)
  next.drop()
})

/** Interleave a waiter between the read of the lock and the first compare and exchange. */
function duringRelease({ page, core, words }: PageStore, meet: () => void) {
  const { modules } = core!.needed
  const sim = transparent(modules.tables, () => {})
  const lock = (page.at.base + Head.LOCK) * Int32Array.BYTES_PER_ELEMENT
  let looks = 0
  const wakes: number[] = []
  const host = new CheckedCore(paused ? { ...modules, kernel: paused } : modules, page, undefined, {
    ...sim,
    pause(_site, address) {
      if (address === lock && ++looks === 2) meet()
    },
    notify(site, address, count) {
      expect(address).toBe(lock)
      expect(words[Head.LOCK]).toBe(FREE)
      wakes.push(count)
      return sim.notify(site, address, count)
    },
  })
  page.condemn(GONE)
  expect(new LockKeeper(page, GONE).winOnceMore()).toBe(true)
  host.releaseFor(GONE)
  const afterFirst = words[Head.LOCK]!
  expect(looks).toBeGreaterThanOrEqual(2)
  host.releaseFor(GONE)
  return { afterFirst, wakes }
}

inRust("a new waiter mark causes a retry and exactly one wake", () => {
  const store = pageStore()
  const { afterFirst, wakes } = duringRelease(store, () =>
    Atomics.or(store.words, Head.LOCK, LOCK_WAITERS),
  )
  expect(afterFirst).toBe(FREE)
  expect(wakes).toEqual([1])
  expect(store.words[Head.LOCK]).toBe(FREE)
})

inRust("a waiter who already won keeps the lock and gets no second wake", () => {
  const store = pageStore()
  const next = new LockKeeper(store.page, OTHER)
  const { afterFirst, wakes } = duringRelease(store, () => {
    store.core!.needed.releaseFor(GONE)
    next.take()
  })
  expect(afterFirst).not.toBe(FREE)
  expect(wakes).toEqual([])
  next.drop()
})
