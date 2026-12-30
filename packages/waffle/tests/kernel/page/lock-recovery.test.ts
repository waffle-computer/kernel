/**
 * Whoever takes the lock from a Worker that is gone must not take it from the next one who has it, and leaves nobody asleep. One
 * thread plays the page and all Workers. Somebody else comes in before each access to the word of the lock, one after the other, so
 * a test has tried every order in which they can meet there.
 */
import { afterAll, expect, spyOn, test } from "bun:test"
import { TableOwner } from "../../../kernel/core/host/table-owner.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { DISK_OWNER, G, P, PROC_BASE, ProcState, ROOT_UID } from "../../../kernel/tables/layout.ts"
import { LockTaken, noteWaiter, takenFrom, unlessTaken } from "../../../kernel/tables/lock.ts"
import { Condemned } from "../../../kernel/tables/process.ts"
import { Head, LOCK_OWNER } from "../../../kernel/tables/store.ts"
import { NO_THREAD, Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { auditFiles } from "../audit/files.ts"
import { auditKernel } from "../audit/kernel.ts"
import { Core } from "../core/builds.ts"
import { CheckedCore } from "../core/checked.ts"
import { coreFile } from "../core/files.ts"
import { transparent } from "../core/sim.ts"
import { buildWithSteps } from "../core/stepped.ts"
import { holderOf, LockKeeper } from "../lock-keeper.ts"
import { chooseForFile, openFiles } from "../scene.ts"
import { GONE, OTHER } from "../world.ts"
import { pageStore, type PageStore } from "./page-store.ts"

const selected = await chooseForFile(afterAll)
const steps = buildWithSteps(selected)
const withSteps = test.skipIf(steps === undefined)
/** Only a build with steps says when it is about to touch the lock. With the plain one selected, the rest of the page stays plain. */
const paused =
  steps !== undefined && selected === Core.RUST
    ? await WebAssembly.compile(await coreFile("checked/kernel.wasm"))
    : undefined
const FREE = 0
const HALF_MADE = 77
const TURNS = 6
/** The page waits once after it was refused, and once more when it has asked again in vain. */
const ASKED_AGAIN = 2
const TOOL = "/tool"
const EXECUTABLE = 0o755

const nothing = (): void => {}
const audit = ({ page, files }: PageStore): string[] =>
  auditKernel(page).concat(auditFiles(page, files))
/** The rows of all processes, but for the word that changes whenever somebody is woken. The page wakes everybody when a Worker goes. */
function processes({ page }: PageStore): Int32Array {
  const rows = page.words.slice(PROC_BASE, PROC_BASE + page.at.processes * P.WORDS)
  for (let row = 0; row < rows.length; row += P.WORDS) rows[row + P.Wake] = 0
  return rows
}

/** What the lock said when somebody was woken who waits for it, and how many could be. */
interface Wake {
  readonly word: number
  readonly count: number
}
/** The core of one owner, and what happens at the lock while it makes a call. */
class Watched {
  readonly core: CheckedCore
  readonly wakes: Wake[] = []
  /** Everybody who had it. */
  readonly holders = new Set<number>()
  hasMet = false
  /** `meet` runs once, before access number `left` to the word of the lock, in Rust or in the host. */
  constructor(
    { page, core, words }: PageStore,
    owner: TableOwner,
    private left = Infinity,
    private readonly meet = nothing,
  ) {
    const { modules } = core!.needed
    const sim = transparent(modules.tables, nothing)
    const lock = (page.at.base + Head.LOCK) * Int32Array.BYTES_PER_ELEMENT
    this.core = new CheckedCore(paused ? { ...modules, kernel: paused } : modules, owner, nothing, {
      ...sim,
      pause: (_site, address) => {
        const holder = words[Head.LOCK]! & LOCK_OWNER
        if (holder !== FREE) this.holders.add(holder)
        if (address === lock) this.look()
      },
      notify: (site, address, count) => {
        if (address === lock) this.wakes.push({ word: words[Head.LOCK]!, count })
        return sim.notify(site, address, count)
      },
    })
    owner.mutex.chaos = () => this.look()
    owner.core = this.core
  }
  private look(): void {
    if (this.hasMet || this.left-- > 0) return
    this.hasMet = true
    this.meet()
  }
}
/** Until the call is over before they meet. `attempt` says whether they did. */
async function inEveryOrder(attempt: (at: number) => boolean | Promise<boolean>): Promise<void> {
  let at = 0
  while (await attempt(at)) at++
}

/** A Worker that lives. When it gets the lock it is in the middle of a change for a while. */
class Rival {
  readonly owner: TableOwner
  /** What it is changing now, as it was before. */
  private before: number | undefined
  /** How many calls of the page have asked again while this one had the lock. */
  refused = 0
  constructor(
    private readonly store: PageStore,
    private readonly number = OTHER,
  ) {
    this.owner = new TableOwner(store.page.memory, store.page.at, number)
  }
  /** False when it would have to wait. From a Worker that was told to stop it takes the lock at once, as every waiter does. */
  begin(): boolean {
    const { page, words } = this.store
    if (takenFrom(words, this.owner.mutex) === undefined) {
      noteWaiter(words)
      return false
    }
    this.owner.take()
    this.before = page.words[G.Blocks]!
    new LockKeeper(page, this.number).cutOff(G.Blocks, HALF_MADE)
    return true
  }
  /** Nobody has touched its change or its lock meanwhile. */
  finish(): void {
    const { page, words } = this.store
    if (this.before === undefined) return
    const { mutex } = this.owner
    expect([mutex.held(), page.words[G.Blocks]!, words[Head.UNDO]!]).toEqual([true, HALF_MADE, 1])
    page.words[G.Blocks] = this.before
    words[Head.UNDO] = 0
    this.before = undefined
    mutex.drop()
  }
  /** The page asks again while this one has the lock, and gets it only once this one has finished. */
  async finishDuring<T>(ask: () => Promise<T>): Promise<T> {
    const waits = spyOn(this.store.page.mutex, "nextLook")
    let isOver = false
    const asking = ask().finally(() => (isOver = true))
    while (!isOver && waits.mock.calls.length < ASKED_AGAIN) await Bun.sleep(0)
    // Whoever was refused and is over has given up.
    expect(waits.mock.calls.length).not.toBe(1)
    if (waits.mock.calls.length > 0) this.refused++
    this.finish()
    const answer = await asking
    waits.mockRestore()
    return answer
  }
}
/** The page tells a Worker to stop, and that one wins the lock once more and is cut off with it. */
function stopWithTheLock({ page }: PageStore): void {
  page.condemn(GONE)
  expect(new LockKeeper(page, GONE).winOnceMore()).toBe(true)
}

withSteps(
  "the page takes the lock of an ended Worker only once, and never from a new owner",
  async () => {
    let [stolen, later, refused] = [0, 0, 0]
    await inEveryOrder(async (at) => {
      const store = pageStore()
      const { page } = store
      stopWithTheLock(store)
      const rival = new Rival(store)
      let isStale = false
      const watched = new Watched(store, page, at, () => {
        isStale = holderOf(page) === GONE + 1
        const hasBegun = rival.begin()
        if (isStale) expect(hasBegun).toBe(true)
        if (isStale) stolen++
        else if (hasBegun) later++
      })
      const takeOver = spyOn(watched.core, "takeOver")
      const recovered = await rival.finishDuring(() => page.recover(GONE))
      expect(recovered).toEqual({ heldLock: !isStale, undone: 0 })
      expect(takeOver).toHaveBeenCalledTimes(1)
      await rival.finishDuring(() => page.revive(GONE))
      refused += rival.refused
      expect(holderOf(page)).toBe(FREE)
      expect(audit(store)).toEqual([])
      return watched.hasMet
    })
    // Before the look at the lock, and between that and the swap.
    expect(stolen).toBe(2)
    expect(later).toBeGreaterThan(0)
    expect(refused).toBeGreaterThan(stolen)
  },
)

withSteps.each([
  ["a Worker for programs", GONE],
  ["the disk Worker", DISK_OWNER],
])(
  "%s ends in the middle of a change, and whoever begins to wait for the lock then is woken once it is free",
  async (_who, number) => {
    let noted = 0
    await inEveryOrder(async (at) => {
      const store = pageStore()
      const { page, words, core } = store
      const before = page.words[G.Blocks]!
      const ended = new LockKeeper(page, number)
      ended.take()
      ended.cutOff(G.Blocks, HALF_MADE)
      const watched = new Watched(store, page, at, () => {
        if (noteWaiter(words) !== FREE) noted++
      })
      expect(watched.core.takeOver(number)).toBe(1)
      expect(watched.wakes).toEqual([{ word: FREE, count: 1 }])
      expect([words[Head.LOCK]!, page.words[G.Blocks]!]).toEqual([FREE, before])
      page.core = core!.needed
      const undertaker = new Undertaker(page)
      if (number === DISK_OWNER) await undertaker.loseDisk(number)
      else await undertaker.find({ number, gone: Promise.resolve() })
      expect(words[Head.DISK_GONE]).toBe(Number(number === DISK_OWNER))
      expect(audit(store)).toEqual([])
      return watched.hasMet
    })
    // Before the look, before the swap, and before the lock is given back.
    expect(noted).toBe(3)
  },
)

withSteps(
  "a waiter leaves the lock to the next Worker with the number of the one it saw",
  async () => {
    const store = pageStore()
    const { page, words } = store
    stopWithTheLock(store)
    const seen = words[Head.LOCK]!
    const waiter = new TableOwner(page.memory, page.at, OTHER)
    waiter.mutex.mayPark = false
    const { core } = new Watched(store, waiter)
    const over: Promise<unknown>[] = []
    let next: Rival | undefined
    waiter.mutex.chaos = () => {
      waiter.mutex.chaos = undefined
      // The first step of each needs only the lock, so the number is free when they return.
      over.push(page.recover(GONE), page.revive(GONE))
      next = new Rival(store, GONE)
      expect(next.begin()).toBe(true)
    }
    const before = processes(store)
    expect(() => core.createHost(ROOT_UID, ROOT_UID)).toThrow(LockTaken)
    expect(next!.owner.mutex.mine).not.toBe(seen)
    next!.finish()
    await Promise.all(over)
    expect(processes(store)).toEqual(before)
    expect(core.createHost(ROOT_UID, ROOT_UID)).toBeGreaterThanOrEqual(0)
    expect(audit(store)).toEqual([])
  },
)

withSteps.each([
  ["what a host does after an exception", (core: CheckedCore): unknown => core.abandon()],
  ["its next call", (core: CheckedCore): unknown => core.createHost(ROOT_UID, ROOT_UID)],
] as const)(
  "a Worker that was told to stop is cut off with the lock, and goes on with %s: it changes nothing",
  async (_what, goOn) => {
    let stolen = 0
    await inEveryOrder(async (at) => {
      const store = pageStore()
      const { page } = store
      const worker = new TableOwner(page.memory, page.at, GONE)
      const rival = new Rival(store)
      const watched = new Watched(store, worker, at, () => {
        if (holderOf(page) === GONE + 1) stolen++
        rival.begin()
      })
      stopWithTheLock(store)
      const before = processes(store)
      expect(() => {
        goOn(watched.core)
        worker.heed()
      }).toThrow(Condemned)
      rival.finish()
      expect(holderOf(page)).toBe(FREE)
      expect(processes(store)).toEqual(before)
      await new Undertaker(page).find({ number: GONE, gone: Promise.resolve() })
      expect(audit(store)).toEqual([])
      return watched.hasMet
    })
    expect(stolen).toBeGreaterThan(1)
  },
)

withSteps(
  "a Worker that is told to stop while it gets the lock does all of its change or none",
  async () => {
    const ends = { refused: 0, whole: 0, waited: 0 }
    await inEveryOrder(async (at) => {
      const store = pageStore()
      const { page } = store
      const worker = new TableOwner(page.memory, page.at, GONE)
      let isTold = false
      const watched = new Watched(store, worker, at, () => {
        isTold = unlessTaken(() => page.condemn(GONE)) !== undefined
        if (!isTold) ends.waited++
      })
      const before = processes(store)
      let slot: number | undefined
      try {
        slot = watched.core.createHost(ROOT_UID, ROOT_UID)
      } catch (error) {
        if (!(error instanceof Condemned)) throw error
      }
      expect(holderOf(page)).toBe(FREE)
      // Whoever is told before it has the lock may not begin. The page can't say it in the middle of the change.
      expect(slot === undefined).toBe(isTold)
      if (slot === undefined) {
        ends.refused++
        expect(processes(store)).toEqual(before)
      } else {
        ends.whole++
        expect(page.proc(slot, P.State)).toBe(ProcState.Running)
      }
      await new Undertaker(page).find({ number: GONE, gone: Promise.resolve() })
      if (slot !== undefined) expect(page.proc(slot, P.State)).not.toBe(ProcState.Running)
      expect(audit(store)).toEqual([])
      return watched.hasMet
    })
    expect(ends.refused).toBeGreaterThan(0)
    expect(ends.waited).toBeGreaterThan(0)
    expect(ends.whole).toBe(ends.waited + 1)
  },
)

withSteps(
  "a Worker is told to stop while it waits for the lock without sleeping: it stops waiting, and changes nothing",
  async () => {
    const store = pageStore()
    const { page, beside } = store
    beside.root.put(TOOL, new Uint8Array(1), EXECUTABLE)
    const before = openFiles(beside.world)
    const worker = new TableOwner(page.memory, page.at, GONE)
    const { core } = new Watched(store, worker)
    const file = core.openProgram(NO_THREAD, TOOL, new Unfinished(NO_THREAD))
    if (typeof file !== "object") throw new Error(`open failed: ${file}`)
    const rival = new Rival(store)
    expect(rival.begin()).toBe(true)
    const again = spyOn(worker.mutex, "again")
    const waited = core.forgetAhead(file.handle, worker.mutex)
    // It was refused, and waits for its next try. Without that the burial would close the file all the same.
    expect(again).toHaveBeenCalledTimes(1)
    expect(openFiles(beside.world)).toBe(before + 1)
    rival.finish()
    stopWithTheLock(store)
    expect(rival.begin()).toBe(true)
    await waited
    rival.finish()
    expect(openFiles(beside.world)).toBe(before + 1)
    await new Undertaker(page).find({ number: GONE, gone: Promise.resolve() })
    expect(openFiles(beside.world)).toBe(before)
    expect(audit(store)).toEqual([])
  },
)

withSteps(
  "a number can be used again and again, and each Worker that has it is told apart",
  async () => {
    const store = pageStore()
    const { page } = store
    const undertaker = new Undertaker(page)
    const words = new Set<number>()
    for (let turn = 0; turn < TURNS; turn++) {
      const worker = new TableOwner(page.memory, page.at, GONE)
      const { core, holders } = new Watched(store, worker)
      expect(core.createHost(ROOT_UID, ROOT_UID)).toBeGreaterThanOrEqual(0)
      // Rust and the host have the same word for it.
      expect(Array.from(holders)).toEqual([worker.mutex.mine])
      words.add(worker.mutex.mine)
      expect(words.size).toBe(turn + 1)
      // Every second one ends by itself, in the middle of a change.
      const isAsked = turn % 2 === 0
      if (isAsked) stopWithTheLock(store)
      else {
        const ended = new LockKeeper(page, GONE)
        ended.take()
        ended.cutOff(G.Blocks, HALF_MADE)
      }
      const { held, undone } = await undertaker.find({ number: GONE, gone: Promise.resolve() })
      expect({ held, undone }).toEqual({ held: true, undone: isAsked ? 0 : 1 })
      expect(audit(store)).toEqual([])
    }
  },
)

test("a change that would go on after it has returned is refused by the types", () => {
  const { page } = pageStore()
  // @ts-expect-error A promise is not the end of a change.
  const refused = (): unknown => page.whenFree(async () => 1)
  // @ts-expect-error The same for the lock itself.
  const refusedToo = (): unknown => page.mutex.whenFree(() => Promise.resolve())
  expect([refused, refusedToo]).toHaveLength(2)
})
