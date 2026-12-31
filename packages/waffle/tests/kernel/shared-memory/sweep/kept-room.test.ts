/** Mapped files that are saved while all of the disk's memory has pages for programs that have asked for them and had no turn since. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { AREA } from "../../../../kernel/core/area.ts"
import { Errno, P, PAGE_OWNER, PROC_BASE } from "../../../../kernel/tables/layout.ts"
import { FIRST_PROCESS_LOAD } from "../../../../kernel/tables/memory.ts"
import { Head, LOAD_ROOM, LoadField, LoadState } from "../../../../kernel/tables/store.ts"
import { Core } from "../../core/builds.ts"
import { childOf } from "../../core/relatives.ts"
import type { RustCore } from "../../core.ts"
import { chooseForFile } from "../../scene.ts"
import { AFTER } from "./beside.ts"
import { PAGE, STORE_PAGE } from "./fixture.ts"
import { isWhole, Loop } from "./loop.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)

let loop: Loop
afterEach(() => loop?.end())

const WANTED = "/open/wanted"
const MAPPED = "/open/kept-out"
/** `WaitSite::PAGES_TOGETHER`: all that the thread has asked for stays, not only its first page. */
const TOGETHER = 6
/** So often the save looks for room before the program has its turn. */
const LOOKS = 5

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

inRust("a sync waits for the room that programs leave once they had their turn", async () => {
  loop = new Loop()
  const { mapping } = await loop.mapped(PAGE, MAPPED)
  loop.stored.writeAll(mapping, AFTER)
  const question = await keepAll()
  let looks = 0
  loop.onRoom = () => void looks++
  loop.start()
  const ticket = loop.ask()
  const isAnswered = (): boolean => loop.w[Head.SYNC_DONE]! - ticket >= 0
  await loop.until("it has looked for room", () => looks >= LOOKS || isAnswered())
  expect(isAnswered()).toBe(false)
  loop.w[question + LoadField.STATE] = LoadState.NONE
  expect(await loop.hears(ticket)).toBe(0)
  isWhole(loop.stored.savedIn(MAPPED), AFTER, PAGE)
  expect(loop.stored.failures).toEqual([])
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
    const what = this.asks(of, first, count)
    // As every call does that has to wait.
    if (what >= 0n) this.calls.is_brought(this.caller, what)
  }
  /** The disk brings it, and the program has no turn yet. */
  getsPage(): void {
    const { disk, volume } = loop.stored
    this.needs(volume.h.world.rowOf(WANTED), 0, 1)
    disk.serveLoads()
    expect(this.keeps).toBe(true)
  }
  needsSave(): void {
    this.needs(0, SAVE, 0)
  }
  /** Negative: the call ends with this errno. */
  asksForRoom(): bigint {
    return this.asks(0, LOAD_ROOM, 1)
  }
  /** The disk can't make that room, and says so. */
  isRefused(errno: number): void {
    loop.w[this.question + LoadField.ERRNO] = -errno
    loop.w[this.question + LoadField.STATE] = LoadState.DONE
  }
  isOver(): void {
    this.calls.file_over(this.caller)
  }
  get keeps(): boolean {
    return loop.w[this.question + LoadField.STATE] === LoadState.DONE
  }
}
/** The other pages in memory are changed ones, and the disk takes nothing from now on. */
function changeAll(big: number): void {
  const { scene, stored } = loop
  const { by, seat } = scene.world
  const inode = scene.world.rowOf(BIG)
  for (let i = 0; stored.loader.load(inode, i, 1) === 0; i++) {
    by.seek(seat.proc, big, i * STORE_PAGE, 0)
    expect(by.write(seat.proc, big, new Uint8Array(8).fill(9))).toBe(8)
  }
  stored.volume.file.write = () => {
    throw new DOMException("no space left on device", "QuotaExceededError")
  }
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
  inRust(`a full disk ends a sync for which a program keeps a page, once ${how}`, async () => {
    loop = new Loop()
    const { scene, stored, w } = loop
    const { h } = stored.volume
    const { mapping } = await loop.mapped(PAGE, MAPPED)
    stored.writeAll(mapping, AFTER)
    await stored.cold(STORE_PAGE, WANTED)
    const big = await stored.cold(BIG_PAGES * STORE_PAGE, BIG)
    const { slot } = childOf(h, h.task, worker)
    const asker = new Asker(worker === PAGE_OWNER ? scene.agent : scene.core, slot)
    asker.getsPage()
    changeAll(big)
    const ticket = loop.ask()
    loop.start()
    await loop.until("the disk is full", () => w[Head.FULL] !== 0)
    expect(w[Head.SYNC_DONE]! - ticket).toBeLessThan(0)
    goesOn(asker)
    expect(await loop.hears(ticket)).toBe(Errno.NOSPC)
    expect(asker.keeps).toBe(false)
  })

/** The page makes its call again from the start. So it can need a save first, and only then what it was refused. */
inRust("the page hears why there is no room, also when it has waited for a save in between", async () => {
  loop = new Loop()
  const { scene, stored } = loop
  const { h } = stored.volume
  const asker = new Asker(scene.agent, childOf(h, h.task, PAGE_OWNER).slot)
  expect(asker.asksForRoom()).toBeGreaterThanOrEqual(0n)
  asker.isRefused(Errno.IO)
  asker.needsSave()
  expect(asker.asksForRoom()).toBe(BigInt(-Errno.IO))
})
