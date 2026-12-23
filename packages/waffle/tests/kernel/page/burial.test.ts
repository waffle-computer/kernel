/** How the page ends a Worker. One thread plays all Workers. */
import { expect, test } from "bun:test"
import { auditFiles, Files, Kernel, G, P, PAGE_OWNER, ProcState } from "../core.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { makeWorld, newWorker, OTHER } from "../world.ts"

const UNFINISHED = 77

test("a Worker ends by itself in the middle of a change, just before the page wants to end it: the page doesn't wait for its lock", async () => {
  const { kernel, files, at, tasks } = makeWorld()
  const memory = kernel.words.buffer as SharedArrayBuffer
  const there = newWorker(memory, at, OTHER, tasks)
  const page = new Kernel(memory, at, PAGE_OWNER)
  const undertaker = new Undertaker(page, new Files(memory, at, PAGE_OWNER + 1))
  there.kernel.begin()
  const slot = there.kernel.createHost(OTHER)
  const before = page.words[G.Blocks]!
  there.kernel.lock()
  there.kernel.set(G.Blocks, UNFINISHED)
  // The page asks first, and hears a moment later that the Worker is gone.
  const { promise: gone, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, 5)
  const { held, undone } = await undertaker.condemn({
    worker: { terminate() {} } as unknown as Worker,
    number: OTHER,
    gone,
  })
  expect({ held, undone }).toEqual({ held: true, undone: 1 })
  expect(page.words[G.Blocks]).toBe(before)
  expect(page.mutex.holder).toBe(0)
  expect(page.proc(slot, P.State)).not.toBe(ProcState.Running)
  expect(page.audit().concat(auditFiles(page, files))).toEqual([])
})
