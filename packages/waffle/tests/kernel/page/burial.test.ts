/** How the page ends a Worker. One thread plays all Workers. */
import { expect, test } from "bun:test"
import { auditFiles, Files, Kernel, G, Head, P, PAGE_OWNER, ProcState } from "../core.ts"
import { PageField, PageState } from "../../../kernel/core-ts/files/src/shared/layout.ts"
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

test("pages that a lost Worker has taken for a long write are free again", async () => {
  const TAKEN = 300
  const { kernel, files, at } = makeWorld(false, 1024)
  const memory = kernel.words.buffer as SharedArrayBuffer
  const page = new Kernel(memory, at, PAGE_OWNER)
  const undertaker = new Undertaker(page, new Files(memory, at, PAGE_OWNER + 1))
  const { w } = files
  const left = w[Head.PAGES_LEFT]!
  for (let taken = 0; taken < TAKEN; taken++) {
    const row = at.pageTable + w[Head.PAGE_HIGH]! * PageField.WORDS
    w[row + PageField.STATE] = PageState.HELD
    w[row + PageField.AGAIN] = w[Head.HELD + OTHER]!
    w[Head.HELD + OTHER] = w[Head.PAGE_HIGH]!++
    w[Head.PAGES_LEFT]!--
  }
  expect(auditFiles(page, files)).toEqual([])
  await undertaker.condemn({
    worker: { terminate() {} } as unknown as Worker,
    number: OTHER,
    gone: Promise.resolve(),
  })
  expect(w[Head.HELD + OTHER]).toBe(0)
  expect(w[Head.PAGES_LEFT]).toBe(left)
  expect(auditFiles(page, files)).toEqual([])
})
