/** What was deleted is freed, by the call itself or later by the page, and the page's wait for that ends with the runtime. */
import { afterAll, expect, test } from "bun:test"
import { ActsAs } from "../../../kernel/core/shared-numbers.ts"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { G, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { chooseForFile } from "../scene.ts"
import { leaveFileForPage } from "./left-file.ts"
import { pageStore } from "./page-store.ts"

await chooseForFile(afterAll)

/** Too large to be freed in one step. */
const LARGE = 2 ** 20
const LIMIT_MS = 100
const REPAIRS = [G.LocksRecovered, G.UpdatesUndone, G.WordsUndone] as const

test("a large file that the page deletes leaves no page behind, and none of its steps counts as a repair", async () => {
  const { page, files, beside } = pageStore()
  const rust = files.inRust!
  const { w } = files
  expect(rust.isThere("/")).toBe(0)
  const [free, repairs] = [w[Head.PAGES_LEFT]!, REPAIRS.map((count) => page.words[count]!)]
  beside.root.put("/large", new Uint8Array(LARGE))
  expect(w[Head.PAGES_LEFT]).toBeLessThan(free)
  const remove = (): number => rust.sure(rust.unlink("/large", { acts: ActsAs.Itself }))
  expect(Math.abs(await files.patient(remove))).toBe(0)
  await files.reapLater()
  expect(w[Head.DYING]).toBe(0)
  expect(w[Head.PAGES_LEFT]).toBe(free)
  expect(REPAIRS.map((count) => page.words[count]!)).toEqual(repairs)
})
test("the page stops waiting to free a file when the runtime ends, and whoever comes next frees it", async () => {
  const end = new AbortController()
  const { page, files, beside } = pageStore(new LastCalls(LIMIT_MS, end.signal))
  expect(files.inRust!.isThere("/")).toBe(0)
  leaveFileForPage(beside)
  const lock = new LockKeeper(page, PAGE_OWNER + 2)
  lock.take()
  let isOver = false
  const freeing = files.reapLater().then(() => void (isOver = true))
  // While the runtime lives, the page waits for as long as it takes.
  expect(await lock.isAskedFor()).toBe(true)
  expect(isOver).toBe(false)
  end.abort()
  await freeing
  expect(files.w[Head.DYING]).toBeGreaterThan(0)
  expect(await lock.isAskedFor()).toBe(false)
  lock.drop()
  await files.reapLater()
  expect(files.w[Head.DYING]).toBe(0)
})
