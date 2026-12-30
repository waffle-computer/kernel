/** What was deleted is freed after the call, a step at a time, and that too ends with the runtime. */
import { afterAll, expect, test } from "bun:test"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { PageFiles } from "../../../kernel/page/page-files.ts"
import { Durable, Head } from "../../../kernel/tables/store.ts"
import { formatFiles, newMemory } from "../core.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"

// This tries objects that only the core in TypeScript has. The file goes with that one.
await chooseForFile(afterAll, Core.TYPESCRIPT)

/** Too large to be freed in one step. */
const LARGE = 8 * 2 ** 20
const LIMIT_MS = 100

/** Files with a large one that is about to be deleted, and somebody else who can keep the lock. */
function filesWithLarge() {
  const at = kernelLayout()
  const memory = newMemory(at)
  formatFiles(memory, at, Durable.NO)
  const end = new AbortController()
  const files = new PageFiles(memory, at, new LastCalls(LIMIT_MS, end.signal))
  files.putNow("/large", new Uint8Array(LARGE))
  files.actFor(0, 0)
  const lock = new LockKeeper(files, PAGE_OWNER + 2)
  const isFreed = (): boolean => files.w[Head.DYING] === 0
  const remove = (): Promise<number> => files.patient(() => files.unlink(ROOT_INO, "/large"))
  return { files, lock, end, isFreed, remove }
}

test("a large file is freed in steps, and none of them counts as a repair", async () => {
  const { files, isFreed, remove } = filesWithLarge()
  expect(await remove()).toBe(0)
  await files.reapLater()
  expect(isFreed()).toBe(true)
  expect(files.repairs).toBe(0)
})
test("a call that has deleted one is answered when the runtime ends, and the rest is freed by whoever comes next", async () => {
  const { files, lock, end, isFreed, remove } = filesWithLarge()
  const removing = remove()
  // The call has made its change in its first step.
  queueMicrotask(() => lock.take())
  while (!(files.mayReap && (await lock.isAskedFor()))) await Bun.sleep(1)
  expect(isFreed()).toBe(false)
  end.abort()
  expect(await removing).toBe(0)
  expect(await lock.isAskedFor()).toBe(false)
  lock.drop()
  await files.reapLater()
  expect(isFreed()).toBe(true)
})
