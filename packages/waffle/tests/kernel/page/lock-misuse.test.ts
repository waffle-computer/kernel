/** The lock of the core in TypeScript can't be used wrongly without a word: whoever does is found, or refused. */
import { afterAll, expect, test } from "bun:test"
import { G } from "../../../kernel/tables/layout.ts"
import { Kernel, newMemory, formatFiles } from "../core.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"
import { pageInTypeScript, attachHandles } from "../../../kernel/page/own/page-in-typescript.ts"
import { pageFiles } from "../../../kernel/page/page-files.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { Durable } from "../../../kernel/tables/store.ts"
import { NO_END } from "./api/start-later.ts"

// This tries objects that only the core in TypeScript has. The file goes with that one.
await chooseForFile(afterAll, Core.TYPESCRIPT)

const EAGER = 2

function pageStore() {
  const at = kernelLayout({ pages: 512, processes: 64 })
  const memory = newMemory(at)
  formatFiles(memory, at, Durable.NO)
  const page = pageInTypeScript(memory, at)
  const files = pageFiles(memory, at, NO_END)
  attachHandles(page, files)
  return { page, files }
}

test("a change of the page that throws is undone, and the lock is free", async () => {
  const { page } = pageStore()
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
  const { page, files } = pageStore()
  const eager = new Kernel(page.memory, page.at, EAGER)
  expect(eager.mutex.tryTake()).toBe(true)
  expect(() => page.commit()).toThrow("has it")
  expect(() => page.mutex.drop()).toThrow("has it")
  expect(() => files.lock.drop()).toThrow("has it")
  expect(eager.mutex.held()).toBe(true)
  eager.commit()
  expect(() => eager.commit()).toThrow("has it")
})

test("a page that keeps the lock is found at the end of that turn", async () => {
  const { page, files } = pageStore()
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
  const { page } = pageStore()
  // @ts-expect-error A promise is not the end of a change.
  const refused = (): unknown => page.whenTaken(async () => 1)
  // @ts-expect-error The same for the lock itself.
  const refusedToo = (): unknown => page.mutex.whenTaken(() => Promise.resolve())
  expect([refused, refusedToo]).toHaveLength(2)
})
