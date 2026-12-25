/**
 * On the page nobody may have the lock from one turn to the next: any other call of the page would find it "still mine", use it and
 * give it back. One thread plays the page and a Worker that takes the lock whenever the page gives it back.
 */
import { expect, test } from "bun:test"
import {
  Head,
  SharedStore,
  auditFiles,
  Files,
  Kernel,
  G,
  IS_RETIRED,
  P,
  PAGE_OWNER,
  ProcState,
  kernelLayout,
} from "../core.ts"
import { memoryFor, pageCore } from "./api/memory.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { stopByForce } from "../../../kernel/page/over.ts"
import { System } from "../../../kernel/page/system.ts"

const [EAGER, DEAD] = [2, 3] as const
/** So long the eager Worker is in the middle of its change. */
const HELD_MS = 1
/** Then it lets the page through: a file call that takes the lock twice would never end. */
const MOST_CHANGES = 6
/** The page's file call comes just before the call that waits for the lock, or so many microtasks after it. */
const BEFORE = -1
const DELAYS = [BEFORE, 0, 1, 2, 3, 5, 8]

function scene() {
  const at = kernelLayout({ pages: 512, processes: 64 })
  const { memory, core } = memoryFor(at)
  SharedStore.format(memory, at, false)
  const page = new Kernel(memory, at, PAGE_OWNER)
  pageCore(page, core)
  const files = new Files(memory, at, PAGE_OWNER + 1)
  files.lock.mayPark = page.mutex.mayPark = false
  const undertaker = new Undertaker(page, files)
  const dead = new Kernel(memory, at, DEAD)
  dead.begin()
  const slot = dead.createHost(DEAD)
  dead.pipe(slot, false)
  const eager = new Kernel(memory, at, EAGER)
  eager.begin()
  const system = Object.assign(Object.create(System.prototype) as object, {
    kernel: page,
    files,
    options: {},
    undertaker: {},
    remotes: new Map(),
    pending: { stop: () => {} },
    ended: new AbortController(),
    keeperEnd: new AbortController(),
    watchEnd: new AbortController(),
    pageLock: { release: () => {} },
  }) as unknown as System
  return { page, files, undertaker, eager, slot, system }
}
type Scene = ReturnType<typeof scene>

/** From now on the Worker begins a change whenever the page has given the lock back, and ends it a moment later. */
function beEager({ page, files, eager }: Scene) {
  const faults: string[] = []
  const marked = Head.RETIRED + EAGER + 1
  let changes = 0
  const finish = (left: number): void => {
    if (!eager.mutex.held()) return void faults.push(`the lock went to ${eager.mutex.holder}`)
    if (files.w[marked] !== 0) faults.push("marked in the middle of its change")
    if (eager.words[G.Blocks] !== left) faults.push("somebody has changed the tables meanwhile")
    eager.set(G.Blocks, left - 1)
    eager.commit()
    changes++
  }
  const begin = (): void => {
    if (changes === MOST_CHANGES || !eager.mutex.tryTake()) return
    const left = eager.words[G.Blocks]! + 1
    eager.set(G.Blocks, left)
    setTimeout(finish, HELD_MS, left)
  }
  files.lock.onDropped = page.mutex.onDropped = begin
  return { faults, begin, count: () => changes }
}
const microtasks = async (count: number): Promise<void> => {
  for (let i = 0; i < count; i++) await Promise.resolve()
}
const free = async ({ page }: Scene): Promise<void> => {
  while (page.mutex.holder !== 0) await Bun.sleep(1)
}

test("whoever has waited for the lock has it, also when the page uses a file meanwhile", async () => {
  const { page, files } = scene()
  const waited = page.whenTaken(() => page.mutex.held())
  expect(await files.patient(() => files.makeDirs("/a"))).toBe(0)
  expect(await waited).toBe(true)
})

/** What the page does with the lock, and what has to be true afterwards. */
const DEEDS: Readonly<
  Record<string, { do(scene: Scene): Promise<unknown>; isDone?(scene: Scene): boolean }>
> = {
  recover: {
    do: ({ page }) => page.recover(DEAD),
    isDone: ({ page, slot }) => page.proc(slot, P.State) !== ProcState.Running,
  },
  revive: {
    do: async ({ page }) => (await page.recover(DEAD), page.revive(DEAD)),
    isDone: ({ files }) => (files.w[Head.RETIRED + DEAD + 1]! & IS_RETIRED) === 0,
  },
  "condemn and bury": {
    do: ({ undertaker }) =>
      undertaker.condemn({
        worker: { terminate() {} } as unknown as Worker,
        number: DEAD,
        gone: Bun.sleep(3),
      }),
    isDone: ({ page, slot }) => page.proc(slot, P.State) !== ProcState.Running,
  },
  endDiskWaits: { do: ({ page }) => page.endDiskWaits() },
  auditLive: { do: ({ page }) => page.auditLive() },
  reapLater: {
    do: ({ files }) => {
      files.mayReap = true
      return files.reapLater()
    },
  },
  stopByForce: {
    do: ({ page }) => stopByForce(page),
    isDone: ({ page }) => page.words[G.Over] !== 0,
  },
  giveUp: {
    do: ({ system }) => system.stop(),
    isDone: ({ files }) => (files.w[Head.RETIRED + EAGER + 1]! & IS_RETIRED) !== 0,
  },
}
for (const [name, { do: act, isDone }] of Object.entries(DEEDS)) {
  for (const isTaken of [false, true])
    test(`${name}, with a file call of the page and a Worker that takes the lock at once${isTaken ? ", which has it at the start" : ""}`, async () => {
      for (const delay of DELAYS) {
        const all = scene()
        const { page, files } = all
        const { faults, begin, count } = beEager(all)
        if (isTaken) begin()
        const make = (): Promise<number> => files.patient(() => files.makeDirs("/a/b"))
        const early = delay === BEFORE ? make() : undefined
        const acted = act(all)
        // Even waiting for nothing would be one microtask too many.
        if (delay > 0) await microtasks(delay)
        const made = early ?? make()
        await Promise.all([acted, made])
        await free(all)
        files.lock.onDropped = page.mutex.onDropped = undefined
        expect(faults).toEqual([])
        expect(await made).toBe(0)
        // When the system is given up at once, no Worker gets the lock any more.
        if (isTaken || act !== DEEDS.giveUp!.do) expect(count()).toBeGreaterThan(0)
        expect(isDone?.(all) ?? true).toBe(true)
        expect(page.audit().concat(auditFiles(page, files))).toEqual([])
      }
    })
  test(`${name}: the page never has the lock at the end of a turn`, async () => {
    const all = scene()
    let isOver = false
    void act(all).finally(() => (isOver = true))
    for (let turn = 0; !isOver; turn++) {
      expect(`turn ${turn}: ${all.page.mutex.held()}`).toBe(`turn ${turn}: false`)
      await (turn % 50 === 49 ? Bun.sleep(0) : Promise.resolve())
    }
    expect(all.page.mutex.holder).toBe(0)
  })
}

test("a change of the page that throws is undone, and the lock is free", async () => {
  const { page } = scene()
  const before = page.words[G.Blocks]
  const failed = page.whenTaken(() => {
    page.set(G.Blocks, 77)
    throw new Error("out of stack")
  })
  await expect(failed).rejects.toThrow("out of stack")
  expect(page.words[G.Blocks]).toBe(before!)
  expect(page.mutex.holder).toBe(0)
  await page.whenFree(() => page.endEverybody())
})

test("whoever gives the lock back must have it", () => {
  const { page, files, eager } = scene()
  expect(eager.mutex.tryTake()).toBe(true)
  expect(() => page.commit()).toThrow("has it")
  expect(() => page.mutex.drop()).toThrow("has it")
  expect(() => files.lock.drop()).toThrow("has it")
  expect(eager.mutex.held()).toBe(true)
  eager.commit()
  expect(() => eager.commit()).toThrow("has it")
})

test("a page that keeps the lock is found at the end of that turn", async () => {
  const { page, files } = scene()
  const found: string[] = []
  page.mutex.onMisused = files.lock.onMisused = (what) => void found.push(what)
  expect(page.mutex.tryTake()).toBe(true)
  expect(found).toEqual([])
  await Promise.resolve()
  expect(found).toHaveLength(1)
  page.commit()
  page.update(() => page.set(G.Blocks, page.words[G.Blocks]!))
  await Promise.resolve()
  expect(found).toHaveLength(1)
})

test("a change that would go on after it has returned is refused by the types", () => {
  const { page } = scene()
  // @ts-expect-error A promise is not the end of a change.
  const refused = (): unknown => page.whenTaken(async () => 1)
  // @ts-expect-error The same for the lock itself.
  const refusedToo = (): unknown => page.mutex.whenTaken(() => Promise.resolve())
  expect([refused, refusedToo]).toHaveLength(2)
})
