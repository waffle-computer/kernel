import { afterEach, expect, test } from "bun:test"
import { WorkerLifetimeType } from "../core/worker-exit-lock.js"
import { OpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import { OpfsMessage } from "../vfs/diskfs/opfs-messages.js"
import {
  withOriginCatalogLock,
  WORKSPACE_CATALOG_LOCK_NAME,
} from "../vfs/diskfs/workspace-catalog.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import { FailedStartWorker, startupPage } from "./fixtures/opfs-startup-stop.js"
import { pageReport } from "./fixtures/page-process.js"

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)

test.each([
  { failures: Infinity, attempts: 2, held: true },
  { failures: 1, attempts: 2, held: false },
  { failures: 0, attempts: 1, held: false },
])(
  "a failed OPFS attachment keeps the page only while termination fails ($failures refusals)",
  async ({ failures, attempts, held }) => {
    expect(await pageReport(startupPage, String(failures))).toEqual({
      posts: [OpfsMessage.ATTACH],
      attempts,
      terminated: !held,
      granted: 0,
      startupReported: true,
      stopReported: held,
      guardHeld: held,
    })
  },
  40_000,
)

function failedVolume(locks?: LockManager) {
  const host = new OpfsIoHost()
  const worker = new FailedStartWorker()
  const owner = host.owner({ opfsIo: () => worker.asWorker(), locks })
  cleanup.push(() => {
    worker.failures = 0
    return owner.stop(false)
  })
  return { host, worker, owner }
}

test("a failed lifetime post leaves the ungranted volume with its owner for stop retries", async () => {
  const { locks } = withBrowserStorage()
  const { host, worker, owner } = failedVolume(navigator.locks)
  const failure = await rejection(owner.open())
  expect(worker.posts).toEqual([WorkerLifetimeType.HOLD])
  expect(worker.attempts).toBe(1)
  expect(host.reservedHandles).toBe(0)
  expect(() => owner.stop(false)).toThrow(worker.refused)
  expect(worker.terminated).toBe(false)
  expect(failure).toBe(worker.startup)
  worker.failures = 0
  await owner.stop(false)
  await owner.stop(false)
  expect(worker.terminated).toBe(true)
  expect(worker.attempts).toBe(3)
  expect(locks.heldNames()).toEqual([])
})

test("a failed catalog attachment keeps the lock and permit until the same Worker stops", async () => {
  const { locks } = withBrowserStorage()
  const host = new OpfsIoHost()
  const worker = new FailedStartWorker()
  cleanup.push(() => {
    worker.failures = 0
    return host.retirePendingCatalog()
  })
  let ran = false
  const owner = host.owner({ opfsIo: () => worker.asWorker() })
  const writing = withOriginCatalogLock(() =>
    owner.withCatalogWorker(async () => {
      ran = true
    }),
  )
  const failure = await rejection(writing)
  expect(worker.posts).toEqual([OpfsMessage.ATTACH])
  expect(ran).toBe(false)
  expect(host.reservedHandles).toBe(1)
  expect(locks.held(WORKSPACE_CATALOG_LOCK_NAME)).toBe(true)
  expect(failure).toBe(worker.startup)
  expect(await rejection(owner.retirePendingCatalog())).toBe(worker.refused)
  expect(worker.terminated).toBe(false)
  expect(host.reservedHandles).toBe(1)
  worker.failures = 0
  await owner.retirePendingCatalog()
  await locks.whenFree(WORKSPACE_CATALOG_LOCK_NAME)
  await owner.retirePendingCatalog()
  expect(host.reservedHandles).toBe(0)
  expect(worker.attempts).toBe(3)
  expect(worker.terminated).toBe(true)
})

test("a trusted close after a refused stop retires the failed volume just once", async () => {
  const { worker, owner } = failedVolume()
  const failure = await rejection(owner.open())
  expect(worker.attempts).toBe(1)
  worker.exit()
  worker.dispatchEvent(new Event("error"))
  await owner.stop(false)
  expect(worker.attempts).toBe(1)
  expect(failure).toBe(worker.startup)
})
