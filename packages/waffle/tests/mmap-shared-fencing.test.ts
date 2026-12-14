import { expect, onTestFinished, test } from "bun:test"
import { MMAP_SHARED_PAGE_BYTES } from "../core/wasi/memfd-seals.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { SharedMappingManager } from "../vfs/shared/mappings.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { expectVfsErrno } from "./fixtures/shared-mmap-harness.js"

const { contextKey } = ROOT_CALLER

function mappingFixture() {
  const engine = new VfsEngine()
  const file = engine.createMemfd(ROOT_CALLER, false)
  const driver = engine.resolveTmpfsDriver(file.mountId)!
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })
  const detached = Promise.withResolvers<void>()
  const receipts: number[] = []
  let requests = 0
  const manager = new SharedMappingManager(engine, {
    requestProducerMemory: async () => ({ memory, attachSeq: ++requests }),
    notifyProducerMemoryDetached: (_, seq) => {
      receipts.push(seq)
      detached.resolve()
    },
  })
  onTestFinished(async () => {
    await manager.disposeAll()
    await file.close()
  })
  return {
    manager,
    attach: (addr = 0) => manager.attach(contextKey, file, addr, MMAP_SHARED_PAGE_BYTES, 0n),
    active: () => driver.inspectSharedMapping(file.inode).activeMapping,
    detached: detached.promise,
    receipts,
    requests: () => requests,
  }
}

test("retirement at the last unmap fences an already queued attach", async () => {
  const { manager, attach, active, detached, receipts } = mappingFixture()
  const unmap = manager.detach(contextKey, await attach())
  const queued = attach().catch((error: unknown) => error)
  // The receipt arrives before the next operation can take its turn.
  await detached
  const retired = manager.retireProducer(contextKey)
  const first = await Promise.race([queued, retired])
  await Promise.all([unmap, queued, retired])
  expect(active()).toBeUndefined()
  expect(first).toMatchObject({ errno: Errno.ECANCELED })
  expect(receipts).toEqual([1])
})

test("a later attach cannot overtake a queued attach across the last unmap", async () => {
  const { manager, attach, active, detached, requests } = mappingFixture()
  const unmap = manager.detach(contextKey, await attach())
  const queued = attach()
  await detached
  const later = attach()
  const [first, second] = await Promise.all([queued, later, unmap])
  expect(active()?.id).toBe(second)
  expect(requests()).toBe(2)
  await manager.detach(contextKey, first)
  expect(active()?.id).toBe(second)
})

test("retirement fences a queued retry after a failed attach releases memory", async () => {
  const { manager, attach, detached, active } = mappingFixture()
  const failed = expectVfsErrno(attach(MMAP_SHARED_PAGE_BYTES), Errno.EINVAL)
  const retry = attach()
  await detached
  await Promise.all([
    failed,
    manager.retireProducer(contextKey),
    expectVfsErrno(retry, Errno.ECANCELED),
  ])
  expect(active()).toBeUndefined()
})

test("an attach submitted during retirement cannot reopen the producer", async () => {
  const { manager, attach, active, receipts } = mappingFixture()
  await attach()
  const retirement = manager.retireProducer(contextKey)
  await Promise.all([retirement, expectVfsErrno(attach(), Errno.ECANCELED)])
  expect(active()).toBeUndefined()
  expect(receipts).toEqual([1])
  await manager.detach(contextKey, await attach())
  expect(receipts).toEqual([1, 2])
})
