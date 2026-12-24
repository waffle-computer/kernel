/** What was deleted is freed after the call, a step at a time, and that too ends with the runtime. */
import { expect, test } from "bun:test"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { PageFiles } from "../../../kernel/page/page-files.ts"
import {
  Files,
  Head,
  kernelLayout,
  LOCK_WAITERS,
  newMemory,
  PAGE_OWNER,
  ROOT_INO,
  SharedStore,
} from "../core.ts"

/** Too large to be freed in one step. */
const LARGE = 8 * 2 ** 20
const LIMIT_MS = 100
const LOOK_MS = 200

/** Files with a large one that is about to be deleted, and somebody else who can keep the lock. */
function filesWithLarge() {
  const at = kernelLayout()
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  const end = new AbortController()
  const files = new PageFiles(memory, at, new LastCalls(LIMIT_MS, end.signal))
  files.putNow("/large", new Uint8Array(LARGE))
  files.actFor(0, 0)
  const { lock } = new Files(memory, at, PAGE_OWNER + 2)
  const isFreed = (): boolean => files.w[Head.DYING] === 0
  const remove = (): Promise<number> => files.patient(() => files.unlink(ROOT_INO, "/large"))
  return { files, lock, end, isFreed, remove }
}
async function isAskedFor(w: Int32Array): Promise<boolean> {
  Atomics.and(w, Head.LOCK, ~LOCK_WAITERS)
  await Bun.sleep(LOOK_MS)
  return (Atomics.load(w, Head.LOCK) & LOCK_WAITERS) !== 0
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
  while (!(files.mayReap && (await isAskedFor(files.w)))) await Bun.sleep(1)
  expect(isFreed()).toBe(false)
  end.abort()
  expect(await removing).toBe(0)
  expect(await isAskedFor(files.w)).toBe(false)
  lock.drop()
  await files.reapLater()
  expect(isFreed()).toBe(true)
})
