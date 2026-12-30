import { afterAll, expect, test } from "bun:test"
import { auditStore, stopIfUnsaved } from "../page-locks.ts"
import { Over } from "../../../kernel/tables/apps.ts"
import { G, LANES } from "../../../kernel/tables/layout.ts"
import { pageStore } from "../page/page-store.ts"
import { stopSystem } from "../processes.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"

await chooseForFile(afterAll)

test("the store audit leaves another holder alone and releases its own lock", async () => {
  const { files, lock } = pageStore()
  lock.take()
  const holder = files.lock.holder
  try {
    const expired = -1
    expect(await auditStore(files, expired)).toEqual(["the lock stays taken"])
    expect(files.lock.holder).toBe(holder)
  } finally {
    lock.drop()
  }
  expect(await auditStore(files)).toEqual([])
  expect(files.lock.holder).toBe(0)
})

test("only a change still due on disk leaves the simulated Worker holding the lock", async () => {
  const { page, files } = pageStore()
  expect(stopIfUnsaved(page, files.w)).toBeUndefined()
  expect(files.lock.holder).toBe(0)
  const { kernel, store, root } = makeWorld(true)
  root.put("/open/unsaved", Uint8Array.of(91))
  const kept = stopIfUnsaved(kernel, store)
  if (!kept) throw new Error("no unsaved file held back")
  try {
    expect(kernel.mutex.holder).toBe(LANES + 1)
    expect(stopIfUnsaved(kernel, store)).toBeUndefined()
    expect(kernel.mutex.holder).toBe(LANES + 1)
  } finally {
    kept.drop()
  }
  expect(kernel.mutex.holder).toBe(0)
  expect(root.read("/open/unsaved")).toEqual(Uint8Array.of(91))
})

test("stopping the system is visible to every Worker", () => {
  const { kernel, words } = makeWorld()
  expect(words[G.Over]).toBe(Over.NO)
  stopSystem(kernel)
  expect(words[G.Over]).toBe(Over.STOPPED)
})

