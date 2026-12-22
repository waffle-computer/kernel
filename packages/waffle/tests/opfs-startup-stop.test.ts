import { afterEach, expect, jest, spyOn, test } from "bun:test"
import { useLifetimeRecheckClock } from "../core/lifetime.js"
import {
  reportWorkerLifetime,
  WorkerLifetimeType,
  type HoldWorkerLifetime,
} from "../core/worker-exit-lock.js"
import { registerSendOrThrowPost } from "../core/worker-post.js"
import { Errno } from "../vfs/errno.js"
import { createPageOpfsIo, OpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import { OpfsMessage } from "../vfs/diskfs/opfs-messages.js"
import {
  withOriginCatalogLock,
  WORKSPACE_CATALOG_LOCK_NAME,
} from "../vfs/diskfs/workspace-catalog.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import type { FakeLocks } from "../../../tools/waffle-sim/origin/locks.ts"
import { FailedStartWorker, startupPage } from "./fixtures/opfs-startup-stop.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { pageReport } from "./fixtures/page-process.js"

const { cleanup, releases, withBrowserStorage } = catalogMountHarness(afterEach)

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

function failedOwner(locks?: LockManager) {
  const host = new OpfsIoHost()
  const worker = new FailedStartWorker()
  const owner = host.owner({ opfsIo: () => worker.asWorker(), locks })
  cleanup.push(() => owner.stop(false))
  cleanup.push(() => {
    worker.failures = 0
    return owner.retirePendingCatalog()
  })
  return { host, worker, owner }
}

test("a failed lifetime post leaves the ungranted volume with its owner for stop retries", async () => {
  const { locks } = withBrowserStorage()
  const { host, worker, owner } = failedOwner(navigator.locks)
  const failure = await rejection(owner.open())
  expect(worker.posts).toEqual([WorkerLifetimeType.HOLD])
  expect(worker.attempts).toBe(1)
  expect(host.reservedHandles).toBe(0)
  expect(locks.heldNames()).toEqual([])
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
  const { host, worker, owner } = failedOwner()
  let ran = false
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
  const { worker, owner } = failedOwner()
  const failure = await rejection(owner.open())
  expect(worker.attempts).toBe(1)
  worker.exit()
  worker.dispatchEvent(new Event("error"))
  await owner.stop(false)
  expect(worker.attempts).toBe(1)
  expect(failure).toBe(worker.startup)
})

const IO_CLIENT = "opfs-io"

/** Delay the real lifetime handshake until the page has granted the volume or begun the write. */
function deferLifetime(worker: TestOpfsWorker, locks: FakeLocks) {
  const hold = Promise.withResolvers<HoldWorkerLifetime>()
  const post = worker.postMessage.bind(worker)
  worker.postMessage = (message: HoldWorkerLifetime | Parameters<typeof post>[0]) => {
    if ("arm" in message) return hold.resolve(message)
    post(message)
  }
  registerSendOrThrowPost(worker.postMessage)
  releases.push(() => locks.exit(IO_CLIENT))
  return async () => {
    const request = await hold.promise
    const report = (data: unknown) => worker.dispatchEvent(new MessageEvent("message", { data }))
    await locks.as(IO_CLIENT, () => reportWorkerLifetime(request, report))
    expect(locks.holder(request.arm.exit)).toBe(IO_CLIENT)
    return request.arm
  }
}

test("after a failed transfer and refused stop the grant returns on independent exit", async () => {
  const { locks } = withBrowserStorage()
  const { host, worker, owner } = failedOwner(navigator.locks)
  const identify = deferLifetime(worker, locks)
  const lease = await owner.open(4)
  owner.accept(lease.leaseId)
  cleanup.push(() => {
    lease.opfsControl.close()
    lease.opfsPort.close()
  })
  const lost = Promise.withResolvers<void>()
  const retired = Promise.withResolvers<void>()
  const messages: string[] = []
  lease.opfsControl.onmessage = ({ data }: MessageEvent<string>) => {
    messages.push(data)
    if (data === OpfsMessage.LOST) lost.resolve()
    if (data === OpfsMessage.RETIRED) retired.resolve()
  }
  const close = spyOn(MessagePort.prototype, "close")
  cleanup.push(() => close.mockRestore())
  const arm = await identify()
  await lost.promise
  expect(worker.posts).toEqual([OpfsMessage.ATTACH])
  expect(new Set(close.mock.contexts).size).toBe(3) // Unsent I/O port and both trim ports.
  worker.dispatchEvent(new Event("error"))
  worker.dispatchEvent(new Event("messageerror"))
  expect(worker.attempts).toBe(1)
  expect(host.reservedHandles).toBe(4)
  expect(owner.reservedHandles).toBe(4)
  expect(messages).toEqual([OpfsMessage.LOST])

  locks.exit(IO_CLIENT)
  await locks.whenFree(arm.exit)
  expect(host.reservedHandles).toBe(0)
  expect(owner.reservedHandles).toBe(0)
  await retired.promise
  await owner.stop(false)
  expect(worker.attempts).toBe(1)
  expect(messages).toEqual([OpfsMessage.LOST, OpfsMessage.RETIRED])
  expect(new Set(close.mock.contexts).size).toBe(4) // The page's control port closed too.
  expect(locks.heldNames()).toEqual([])
})

test("an identified catalog Worker's independent exit returns the permit and origin lock", async () => {
  const { locks } = withBrowserStorage()
  jest.useFakeTimers()
  cleanup.push(() => jest.useRealTimers())
  const { host, worker, owner } = failedOwner(navigator.locks)
  const identify = deferLifetime(worker, locks)
  const writing = withOriginCatalogLock(() =>
    owner.withCatalogWorker((client) => client.writeSlot(0, new Uint8Array(1))),
  )
  const arm = await identify()
  expect(await rejection(writing)).toMatchObject({ errno: Errno.EIO })
  expect(worker.posts).toEqual([OpfsMessage.ATTACH])
  expect(worker.attempts).toBe(2) // Loss and transaction cleanup both tried to stop it.
  expect(host.reservedHandles).toBe(1)
  expect(locks.held(WORKSPACE_CATALOG_LOCK_NAME)).toBe(true)

  locks.exit(IO_CLIENT)
  await locks.whenFree(arm.exit)
  expect(host.reservedHandles).toBe(0)
  await locks.whenFree(WORKSPACE_CATALOG_LOCK_NAME)
  await owner.retirePendingCatalog()
  expect(worker.attempts).toBe(2)
  expect(jest.getTimerCount()).toBe(0)
  expect(locks.heldNames()).toEqual([])
})

test("a refused stop rechecks the anchors even if another client keeps the exit lock", async () => {
  const { locks } = withBrowserStorage()
  const worker = new FailedStartWorker()
  const identify = deferLifetime(worker, locks)
  let recheck: (() => Promise<void>) | undefined
  cleanup.push(
    useLifetimeRecheckClock(navigator.locks, {
      schedule(run) {
        recheck = () => {
          recheck = undefined
          return run()
        }
        return () => {
          recheck = undefined
        }
      },
    }),
  )
  const io = createPageOpfsIo(worker.asWorker(), navigator.locks)
  cleanup.push(() => {
    io.mount.opfsPort.close()
    io.mount.opfsControl.close()
    worker.failures = 0
    return io.stop(false)
  })
  const arm = await identify()
  await io.retireFailed
  const keep = Promise.withResolvers<void>()
  releases.push(keep.resolve)
  const held = locks.as("other", () => locks.request(arm.exit, { steal: true }, () => keep.promise))
  expect(recheck).toBeDefined()
  await recheck!()
  expect(() => io.stop()).toThrow(worker.refused)
  locks.exit(IO_CLIENT)
  await recheck!()
  expect(io.stop()).toBeUndefined()
  expect(worker.attempts).toBe(2)
  expect(recheck).toBeUndefined()
  keep.resolve()
  await held
  expect(locks.heldNames()).toEqual([])
})

test("a successfully attached browser Worker keeps its grant until proof even when stop returns", async () => {
  const { locks } = withBrowserStorage()
  const worker = new TestOpfsWorker()
  const identify = deferLifetime(worker, locks)
  const host = new OpfsIoHost()
  const owner = host.owner({ opfsIo: () => worker.asWorker(), locks: navigator.locks })
  cleanup.push(() => owner.stop(false))
  await owner.open(4)
  await identify()
  expect(worker.port).toBeDefined()
  const stopped = owner.stop(false)
  expect(stopped).toBeInstanceOf(Promise)
  expect(worker.terminated).toBe(true)
  expect(host.reservedHandles).toBe(4)
  locks.exit(IO_CLIENT)
  await stopped
  expect(host.reservedHandles).toBe(0)
  expect(locks.heldNames()).toEqual([])
})
