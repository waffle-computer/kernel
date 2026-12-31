/** Mapped files that are saved while all of the disk's memory has pages for programs that have asked for them and had no turn since. */
import { afterAll, afterEach, expect, mock, test } from "bun:test"
import { ENOSPC } from "../../../../core/control/errno.ts"
import { AREA } from "../../../../kernel/core/area.ts"
import { Allowance } from "../../../../kernel/shared-memory/sweep/allowance.ts"
import { bringFromDisk } from "../../../../kernel/shared-memory/sweep/needs.ts"
import { RoomWait } from "../../../../kernel/shared-memory/sweep/room-wait.ts"
import { Errno, P, PAGE_OWNER, PROC_BASE } from "../../../../kernel/tables/layout.ts"
import { FIRST_PROCESS_LOAD } from "../../../../kernel/tables/memory.ts"
import { Head, LOAD_ROOM, LoadField, LoadState } from "../../../../kernel/tables/store.ts"
import { waitsForDisk } from "../../core/disk-loss.ts"
import { childOf } from "../../core/relatives.ts"
import { watch } from "../../core/version.ts"
import { Answer, type RustCore } from "../../core.ts"
import { ALL_STEPS_HANG_MS, chooseForFile, testSteps } from "../../scene.ts"
import { AFTER } from "./beside.ts"
import { PAGE, STORE_PAGE } from "./fixture.ts"
import { isWhole, Loop, slowClock } from "./loop.ts"

await chooseForFile(afterAll)

let loop: Loop
afterEach(async () => {
  mock.restore()
  watch.stores = undefined
  await loop?.end()
})

const WANTED = "/open/wanted"
const MAPPED = "/open/kept-out"
/** `WaitSite::PAGES_TOGETHER`: all that the thread has asked for stays, not only its first page. */
const TOGETHER = 6
/** So often the save looks for room before the program has its turn. */
const LOOKS = 5
/** `LONGEST_MS` in `room-wait.ts`. */
const LONGEST_MS = 2000
/** Not yet all of it, however slow this machine is. */
const [MOST_MS, REST_MS] = [LONGEST_MS - 500, 500] as const

/** A program has asked for a file that is larger than the memory, and the disk has brought what there is room for. Answers its question. */
async function keepAll(): Promise<number> {
  const { stored, w } = loop
  const { h, at } = stored.volume
  const pages = at.pages + 1
  await stored.cold(pages * STORE_PAGE, WANTED)
  const { slot } = childOf(h, h.task)
  const question = Head.LOADS + (FIRST_PROCESS_LOAD + slot) * LoadField.WORDS
  const inode = h.world.rowOf(WANTED)
  w[question + LoadField.INODE] = inode
  w[question + LoadField.FIRST] = 0
  w[question + LoadField.COUNT] = pages
  w[question + LoadField.ERRNO] = 0
  w[question + LoadField.STATE] = LoadState.DONE
  h.world.kernel.words[PROC_BASE + slot * P.WORDS + P.WaitList] = TOGETHER
  for (let page = 0; page < pages && stored.loader.load(inode, page, 1) === 0; page++);
  expect(w[Head.PAGES_LEFT]).toBe(0)
  return question
}

const isAnswered = (ticket: number): boolean => loop.w[Head.SYNC_DONE]! - ticket >= 0
/** The save looks for room again and again, and the sync hears nothing. */
async function waitsForRoom(ticket: number): Promise<void> {
  let looks = 0
  loop.onRoom = () => void looks++
  await loop.until("it has looked for room", () => looks >= LOOKS || isAnswered(ticket))
  expect(isAnswered(ticket)).toBe(false)
}

test("a sync waits for the room that programs leave once they had their turn", async () => {
  loop = new Loop()
  const { mapping } = await loop.mapped(PAGE, MAPPED)
  loop.stored.writeAll(mapping, AFTER)
  const question = await keepAll()
  loop.start()
  const ticket = loop.ask()
  await waitsForRoom(ticket)
  loop.w[question + LoadField.STATE] = LoadState.NONE
  expect(await loop.hears(ticket)).toBe(0)
  isWhole(loop.stored.savedIn(MAPPED), AFTER, PAGE)
  expect(loop.stored.failures).toEqual([])
})

test("a save ends although nobody gives up the pages, and the next one has all of its time again", async () => {
  loop = new Loop()
  const { mapping } = await loop.mapped(PAGE, MAPPED)
  loop.stored.writeAll(mapping, AFTER)
  const question = await keepAll()
  const clock = slowClock()
  loop.start()
  const first = loop.ask()
  await waitsForRoom(first)
  clock.pass(MOST_MS)
  await waitsForRoom(first)
  clock.pass(REST_MS)
  expect(await loop.hears(first)).toBe(Errno.NOSPC)
  expect(loop.scene.isDirty(mapping.part)).toBe(true)
  const second = loop.ask()
  await waitsForRoom(second)
  clock.pass(MOST_MS)
  await waitsForRoom(second)
  loop.w[question + LoadField.STATE] = LoadState.NONE
  expect(await loop.hears(second)).toBe(0)
  isWhole(loop.stored.savedIn(MAPPED), AFTER, PAGE)
  expect(loop.scene.isDirty(mapping.part)).toBe(false)
})

test("all parts of a save have one time to wait for room, and any room starts it again", () => {
  loop = new Loop()
  const clock = slowClock()
  let hasRoom = false
  const loader = {
    ...loop.stored.loader,
    load: () => -ENOSPC,
    room: () => (hasRoom ? Answer.DONE : -ENOSPC),
    isRoomKept: () => true,
  }
  const waited = new RoomWait()
  const newPart = () => {
    const allowed = new Allowance()
    allowed.give(1)
    const needs = bringFromDisk(loop.scene.core, loader, allowed, waited)
    return needs.bring(0, needs.capture(0, 0))
  }
  const waits = { done: false, value: { turn: true } } as const
  const [first, second] = [newPart(), newPart()]
  expect(first.next()).toEqual(waits)
  clock.pass(MOST_MS)
  expect(second.next()).toEqual(waits)
  hasRoom = true
  expect(newPart().next()).toEqual({ done: true, value: Answer.DONE })
  hasRoom = false
  clock.pass(REST_MS)
  expect(first.next()).toEqual(waits)
  clock.pass(MOST_MS)
  expect(second.next()).toEqual(waits)
  clock.pass(REST_MS)
  expect(second.next()).toEqual({ done: true, value: -ENOSPC })
  expect(first.next()).toEqual({ done: true, value: -ENOSPC })
})

/** `SAVE` in `core/src/needs.rs`. */
const SAVE = -(2 ** 31)
const BIG = "/open/big"
const BIG_PAGES = 400

interface Questions {
  ask_disk(caller: number, asked: number): bigint
  is_brought(caller: number, what: bigint): bigint
  file_over(caller: number): void
}
/** A call of a program that needs one page after another, and then a save. The page has its own core, and makes its calls again and again. */
class Asker {
  private readonly caller: number
  private readonly question: number
  private asked = 0

  constructor(
    private readonly core: RustCore,
    slot: number,
  ) {
    this.caller = core.caller(slot)
    this.question = Head.LOADS + (FIRST_PROCESS_LOAD + slot) * LoadField.WORDS
  }
  private get calls(): Questions {
    return this.core.kernel as unknown as Questions
  }
  private asks(of: number, first: number, count: number): bigint {
    const { stage } = this.core
    const area = stage.byteOffset - AREA.STAGE
    const need = { [AREA.NEED_OF]: of, [AREA.NEED_FIRST]: first, [AREA.NEED_COUNT]: count }
    for (const [at, value] of Object.entries(need))
      new Int32Array(stage.buffer, area + Number(at), 1)[0] = value
    return this.calls.ask_disk(this.caller, this.asked++)
  }
  private needs(of: number, first: number, count: number): void {
    this.waits(this.asks(of, first, count))
  }
  /** As every call does that has to wait, and again each time that somebody wakes it. */
  waits(what: bigint): void {
    if (what >= 0n) this.calls.is_brought(this.caller, what)
  }
  asksForPage(): void {
    this.needs(loop.scene.world.rowOf(WANTED), 0, 1)
  }
  /** The disk brings it, and the program has no turn yet. */
  getsPage(): void {
    this.asksForPage()
    this.isServed()
  }
  isServed(): void {
    loop.stored.disk.serveLoads()
    expect(this.keeps).toBe(true)
  }
  /** Answers what it waits for then. */
  asksForSave(): bigint {
    return this.asks(0, SAVE, 0)
  }
  needsSave(): void {
    this.waits(this.asksForSave())
  }
  /** Negative: the call ends with this errno. */
  asksForRoom(): bigint {
    return this.asks(0, LOAD_ROOM, 1)
  }
  /** The disk can't bring it, and says so. With 0 it has. */
  isAnswered(errno: number): void {
    loop.w[this.question + LoadField.ERRNO] = -errno
    loop.w[this.question + LoadField.STATE] = LoadState.DONE
  }
  isOver(): void {
    this.calls.file_over(this.caller)
    this.asked = 0
  }
  get keeps(): boolean {
    return loop.w[this.question + LoadField.STATE] === LoadState.DONE
  }
}
/** The other pages in memory are changed ones, and the disk takes nothing until somebody calls what this answers. */
function changeAll(big: number): () => void {
  const { scene, stored } = loop
  const { by, seat } = scene.world
  const inode = scene.world.rowOf(BIG)
  for (let i = 0; stored.loader.load(inode, i, 1) === 0; i++) {
    by.seek(seat.proc, big, i * STORE_PAGE, 0)
    expect(by.write(seat.proc, big, new Uint8Array(8).fill(9))).toBe(8)
  }
  const { file } = stored.volume
  const write = file.write.bind(file)
  file.write = () => {
    throw new DOMException("no space left on device", "QuotaExceededError")
  }
  return () => void (file.write = write)
}
/** A changed mapped file, a page that only the disk has, a file for all other pages, and somebody who asks. */
async function withAsker(worker?: number) {
  loop = new Loop()
  const { scene, stored } = loop
  const { h } = stored.volume
  const { mapping } = await loop.mapped(PAGE, MAPPED)
  stored.writeAll(mapping, AFTER)
  await stored.cold(STORE_PAGE, WANTED)
  const big = await stored.cold(BIG_PAGES * STORE_PAGE, BIG)
  const { slot } = childOf(h, h.task, worker)
  const asker = new Asker(worker === PAGE_OWNER ? scene.agent : scene.core, slot)
  return { asker, big, slot }
}

const ENDS: readonly (readonly [string, number | undefined, (asker: Asker) => void])[] = [
  ["its call is over", undefined, (asker) => asker.isOver()],
  ["it waits for a save", undefined, (asker) => asker.needsSave()],
  [
    "the page waits for a save that it has asked for before",
    PAGE_OWNER,
    (asker) => {
      asker.needsSave()
      asker.getsPage()
      asker.needsSave()
    },
  ],
]
for (const [how, worker, goesOn] of ENDS)
  test(`a full disk ends a sync for which a program keeps a page, once ${how}`, async () => {
    const { asker, big } = await withAsker(worker)
    asker.getsPage()
    changeAll(big)
    const ticket = loop.ask()
    loop.start()
    await loop.until("the disk is full", () => loop.w[Head.FULL] !== 0)
    expect(isAnswered(ticket)).toBe(false)
    goesOn(asker)
    expect(await loop.hears(ticket)).toBe(Errno.NOSPC)
    expect(asker.keeps).toBe(false)
  })

const LATE: readonly (readonly [string, number | undefined])[] = [
  ["a program", undefined],
  ["a call of the page", PAGE_OWNER],
]
for (const [who, worker] of LATE)
  test(`a full disk ends a sync although the page of ${who} comes only after that has asked for the save`, async () => {
    const { asker, big } = await withAsker(worker)
    asker.asksForPage()
    const save = asker.asksForSave()
    asker.waits(save)
    asker.isServed()
    changeAll(big)
    const ticket = loop.ask()
    loop.start()
    await loop.until("the disk is full", () => loop.w[Head.FULL] !== 0)
    expect(isAnswered(ticket)).toBe(false)
    // The page makes its call again from the start, and a program only looks whether that save is over.
    if (worker === PAGE_OWNER) asker.needsSave()
    else asker.waits(save)
    expect(asker.keeps).toBe(false)
    expect(await loop.hears(ticket)).toBe(Errno.NOSPC)
  })

/** Whoever isn't on the list yet when the page comes isn't woken, so it has to find the page by itself. */
testSteps(
  "a page keeps nothing, whenever it comes while its program begins to wait for a save",
  async () => {
    let onStep = (): void => {}
    watch.stores = () => () => onStep()
    const { asker, slot } = await withAsker()
    const { world } = loop.scene
    let steps = 0
    for (let isReached = true; isReached; steps++) {
      asker.asksForPage()
      // Somebody else's sync was answered. The program makes its call again, and that needs a save now.
      world.wakes.diskAnswered()
      expect(waitsForDisk(world, slot)).toBe(false)
      const save = asker.asksForSave()
      let left = steps
      let isWoken = false
      isReached = false
      onStep = () => {
        if (left-- !== 0) return
        isReached = true
        isWoken = waitsForDisk(world, slot)
        asker.isAnswered(0)
      }
      asker.waits(save)
      onStep = () => {}
      if (isWoken) asker.waits(save)
      expect({ steps, keeps: asker.keeps }).toEqual({ steps, keeps: false })
      asker.isOver()
    }
    expect(steps).toBeGreaterThan(LOOKS)
  },
  ALL_STEPS_HANG_MS,
)

/** A step of the page can end while its question is open. Then nobody gives up what the disk brings for it. */
test("a full disk ends a sync although the page of the browser never gives up its page", async () => {
  const { asker, big } = await withAsker(PAGE_OWNER)
  asker.getsPage()
  const takesAgain = changeAll(big)
  const clock = slowClock()
  const ticket = loop.ask()
  loop.start()
  await loop.until("the disk is full", () => loop.w[Head.FULL] !== 0)
  await waitsForRoom(ticket)
  clock.pass(LONGEST_MS)
  expect(await loop.hears(ticket)).toBe(Errno.NOSPC)
  expect(asker.keeps).toBe(true)
  asker.isOver()
  takesAgain()
  expect(await loop.hears(loop.ask())).toBe(0)
  isWhole(loop.stored.savedIn(MAPPED), AFTER, PAGE)
})

/** The page makes its call again from the start. So it can need a save first, and only then what it was refused. */
test("the page hears why there is no room, also when it has waited for a save in between", async () => {
  loop = new Loop()
  const { scene, stored } = loop
  const { h } = stored.volume
  const asker = new Asker(scene.agent, childOf(h, h.task, PAGE_OWNER).slot)
  expect(asker.asksForRoom()).toBeGreaterThanOrEqual(0n)
  asker.isAnswered(Errno.IO)
  asker.needsSave()
  expect(asker.asksForRoom()).toBe(BigInt(-Errno.IO))
})
