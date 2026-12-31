/** Mapped files that are saved while all of the disk's memory has pages for programs that have asked for them and had no turn since. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { P, PROC_BASE } from "../../../../kernel/tables/layout.ts"
import { FIRST_PROCESS_LOAD } from "../../../../kernel/tables/memory.ts"
import { Head, LoadField, LoadState } from "../../../../kernel/tables/store.ts"
import { Core } from "../../core/builds.ts"
import { childOf } from "../../core/relatives.ts"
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
