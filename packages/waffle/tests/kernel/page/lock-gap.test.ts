/**
 * On the page nobody may have the lock from one turn to the next: any other call of the page would find it "still mine", use it and
 * give it back. One thread plays the page and a Worker that takes the lock whenever the page gives it back.
 */
import { afterAll, expect, test } from "bun:test"
import { FileRows } from "../core/file-rows.ts"
import { DentryField, Head, IS_RETIRED } from "../../../kernel/tables/store.ts"
import { FileType, newStat, ROOT_INO } from "../../../kernel/tables/files.ts"
import { G, P, ProcState } from "../../../kernel/tables/layout.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { stopByForce } from "../../../kernel/page/over.ts"
import { System } from "../../../kernel/page/system.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { chooseForFile } from "../scene.ts"
import { newTask, USERS } from "../world.ts"
import { type Beside, workerOn } from "./beside.ts"
import { pageStore } from "./page-store.ts"
import { auditKernel, auditLive } from "../audit/kernel.ts"
import { auditFiles } from "../audit/files.ts"

await chooseForFile(afterAll)

const ROOT = USERS[0]!
const [EAGER, DEAD] = [2, 3] as const
/** So long the eager Worker is in the middle of its change. */
const HELD_MS = 1
/** Then it lets the page through: a file call that takes the lock twice would never end. */
const MOST_CHANGES = 6
/** The page's file call comes just before the call that waits for the lock, or so many microtasks after it. */
const BEFORE = -1
const DELAYS = [BEFORE, 0, 1, 2, 3, 5, 8]

/** Stop between the last close and its normal cleanup, as a lost Worker can. */
function leaveFileForPage({ system, world }: Beside): void {
  const { core } = world.kernel
  if (!core || typeof core.kernel.close !== "function") throw new Error("missing Rust close")
  const path = "/to-free"
  const bytes = Uint8Array.of(42)
  expect(system.write(path, bytes)).toBe(bytes.length)
  const fd = system.open(path)
  expect(fd).toBeGreaterThanOrEqual(0)
  expect(system.unlink(path)).toBe(0)
  expect(core.kernel.close(core.caller(system.task.slot), fd)).toBeGreaterThanOrEqual(0)
  expect(world.store[Head.DYING]).toBeGreaterThan(0)
}

function scene(needsReap = false) {
  const { page, files, words, beside } = pageStore()
  // Give the page its process before the Worker starts. Otherwise it can reuse the very slot we check after burial.
  if (files.inRust) expect(files.inRust.isThere("/")).toBe(0)
  const undertaker = new Undertaker(page)
  const dead = workerOn(page.memory, page.at, DEAD, [])
  dead.jobs.begin()
  const task = newTask(dead, ROOT)
  const [read, write] = dead.by.pipe(task)
  const { slot } = task
  expect(dead.kernel.file(slot, read)).toBeGreaterThanOrEqual(0)
  expect(dead.kernel.file(slot, write)).toBeGreaterThanOrEqual(0)
  expect(read).not.toBe(write)
  const eager = new LockKeeper(page, EAGER)
  const system = Object.assign(Object.create(System.prototype) as object, {
    kernel: page,
    files,
    options: {},
    undertaker: new Undertaker(page),
    remotes: new Map(),
    pending: { stop: () => {} },
    ended: new AbortController(),
    keeperEnd: new AbortController(),
    watchEnd: new AbortController(),
    pageLock: { release: () => {} },
  }) as unknown as System
  if (needsReap && files.inRust) leaveFileForPage(beside)
  return { page, files, words, undertaker, eager, slot, system }
}
type Scene = ReturnType<typeof scene>

/** From now on the Worker begins a change whenever the page has given the lock back, and ends it a moment later. */
function beEager({ page, files, words, eager }: Scene) {
  const faults: string[] = []
  const marked = Head.RETIRED + EAGER + 1
  let changes = 0
  const finish = (left: number): void => {
    if (words[marked] !== 0) faults.push("marked in the middle of its change")
    if (words[G.Blocks] !== left) faults.push("somebody has changed the tables meanwhile")
    words[G.Blocks] = left - 1
    changes++
    try {
      eager.drop()
    } catch (error) {
      faults.push(String(error))
    }
  }
  const begin = (): void => {
    if (changes === MOST_CHANGES || !eager.tryTake()) return
    const left = words[G.Blocks]! + 1
    words[G.Blocks] = left
    setTimeout(finish, HELD_MS, left)
  }
  files.lock.onDropped = page.mutex.onDropped = begin
  const places = files.inRust ? files.inRust.placesOf(files) : files
  const step = (): number => {
    const errno = places.makeDirs("/a/b")
    // Rust gives the lock back inside the call, without going through SharedLock.drop.
    if (files.inRust && errno === 0) begin()
    return errno
  }
  return { faults, begin, count: () => changes, make: () => places.patient(step) }
}
/** Even after stop, when a program cannot start, the directories must still be in the tables. */
function expectDirectories(files: Scene["files"], names: readonly string[]): void {
  const rows = new FileRows(files)
  let parent = ROOT_INO
  for (const name of names) {
    const entry = Array.from(rows.entries(parent)).find((at) => rows.name(at) === name)
    expect(entry).toBeDefined()
    parent = files.w[entry! + DentryField.CHILD]!
    const stat = newStat()
    rows.fill(parent, stat)
    expect(stat.type).toBe(FileType.DIR)
  }
}
const microtasks = async (count: number): Promise<void> => {
  for (let i = 0; i < count; i++) await Promise.resolve()
}
const free = async ({ page }: Scene): Promise<void> => {
  while (page.mutex.holder !== 0) await Bun.sleep(1)
}

test("whoever has waited for the lock has it, also when the page uses a file meanwhile", async () => {
  const { page, files } = scene()
  const waited = page.mutex.whenTaken(() => {
    const held = page.mutex.held()
    page.mutex.drop()
    return held
  })
  const places = files.inRust ? files.inRust.placesOf(files) : files
  expect(await places.patient(() => places.makeDirs("/a"))).toBe(0)
  expect(await waited).toBe(true)
  expectDirectories(files, ["a"])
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
    isDone: ({ words }) => (words[Head.RETIRED + DEAD + 1]! & IS_RETIRED) === 0,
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
  auditLive: { do: ({ page }) => auditLive(page) },
  reapLater: {
    do: ({ files }) => {
      if (!files.inRust) files.mayReap = true
      return files.reapLater()
    },
    isDone: ({ words }) => words[Head.DYING] === 0,
  },
  stopByForce: {
    do: ({ page }) => stopByForce(page),
    isDone: ({ page }) => page.words[G.Over] !== 0,
  },
  giveUp: {
    do: ({ system }) => system.stop(),
    isDone: ({ words }) => (words[Head.RETIRED + EAGER + 1]! & IS_RETIRED) !== 0,
  },
}
for (const [name, { do: act, isDone }] of Object.entries(DEEDS)) {
  for (const isTaken of [false, true])
    test(`${name}, with a file call of the page and a Worker that takes the lock at once${isTaken ? ", which has it at the start" : ""}`, async () => {
      for (const delay of DELAYS) {
        const all = scene(act === DEEDS.reapLater!.do)
        const { page, files } = all
        const { faults, begin, count, make } = beEager(all)
        if (isTaken) begin()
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
        expectDirectories(files, ["a", "b"])
        // When the system is given up at once, no Worker gets the lock any more.
        if (isTaken || act !== DEEDS.giveUp!.do) expect(count()).toBeGreaterThan(0)
        expect(isDone?.(all) ?? true).toBe(true)
        expect(auditKernel(page).concat(auditFiles(page, files))).toEqual([])
      }
    })
  test(`${name}: the page never has the lock at the end of a turn`, async () => {
    const all = scene(act === DEEDS.reapLater!.do)
    let isOver = false
    void act(all).finally(() => (isOver = true))
    for (let turn = 0; !isOver; turn++) {
      expect(`turn ${turn}: ${all.page.mutex.held()}`).toBe(`turn ${turn}: false`)
      await (turn % 50 === 49 ? Bun.sleep(0) : Promise.resolve())
    }
    expect(all.page.mutex.holder).toBe(0)
    expect(isDone?.(all) ?? true).toBe(true)
  })
}
