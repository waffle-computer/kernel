/** Whoever takes the lock before its last holder processes terminal notes must see a completed close. */
import { afterAll, expect, test } from "bun:test"
import { inTypeScript } from "../../../kernel/page/own/page-in-typescript.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import { Errno, G, MAX_TERMINALS } from "../../../kernel/tables/layout.ts"
import { PTMX } from "../../../kernel/tables/terminal.ts"
import { chooseForFile } from "../scene.ts"
import { pageStore, type PageStore } from "./page-store.ts"

await chooseForFile(afterAll)

const [ROWS, COLUMNS, OWNER] = [24, 80, 0] as const
const PTMX_PATH = "/dev/ptmx"

function make({ page, core }: PageStore): number {
  if (core) return core.terminals.make(ROWS, COLUMNS, OWNER, false)
  const kernel = inTypeScript(page)
  return kernel.update(() => addedTo(kernel).terminals.createForPage(ROWS, COLUMNS, OWNER, false))
}

function closeWhileBusy({ lock, page, core }: PageStore, number: number): void {
  const side = core?.terminals ?? addedTo(inTypeScript(page)).terminals
  lock.take()
  try {
    side.askEnd(number)
  } finally {
    // Drop the lock without running the previous holder's callback yet.
    lock.drop()
  }
  expect(page.words[G.Notes]! & (1 << number)).not.toBe(0)
}

function full(): PageStore {
  const store = pageStore()
  for (let i = 0; i < MAX_TERMINALS; i++) expect(make(store)).toBe(i)
  expect(make(store)).toBe(-Errno.NOSPC)
  return store
}

test("a full page can reuse a terminal closed while another Worker held the lock", () => {
  const store = full()
  const last = MAX_TERMINALS - 1
  closeWhileBusy(store, last)
  expect(make(store)).toBe(last)
  expect(make(store)).toBe(-Errno.NOSPC)
})

test("a program can reuse a closed terminal but cannot take the page's reserve", () => {
  const store = full()
  const { system, root } = store.beside
  expect(system.mkdir("/dev")).toBe(0)
  root.device(PTMX_PATH, PTMX)
  closeWhileBusy(store, MAX_TERMINALS - 1)
  expect(system.open(PTMX_PATH)).toBe(-Errno.NOSPC)
  expect(make(store)).toBe(MAX_TERMINALS - 1)
  closeWhileBusy(store, 0)
  const fd = system.open(PTMX_PATH)
  expect(fd).toBeGreaterThanOrEqual(0)
  expect(system.close(fd)).toBe(0)
  expect(make(store)).toBe(0)
})

test("an open with room leaves the pending close to the usual callback", () => {
  const store = pageStore()
  expect(make(store)).toBe(0)
  closeWhileBusy(store, 0)
  expect(make(store)).toBe(1)
  expect(make(store)).toBe(0)
})

test("posix_openpt can reuse a terminal with a pending close", () => {
  const store = full()
  const { system, world } = store.beside
  closeWhileBusy(store, 0)
  expect(world.by.call(system.task, "tty_openpt", 0)).toBe(0)
  expect(make(store)).toBe(-Errno.NOSPC)
})
