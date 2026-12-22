import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { DiskfsDriver } from "../vfs/diskfs/engine.js"
import {
  CorruptDiskError,
  OPEN_INTENT_BYTES,
  OPEN_INTENT_OFFSET,
  isAllZeroBytes,
} from "../vfs/diskfs/format.js"
import { OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js"
import { MetaImage } from "../vfs/diskfs/opfs-identity.js"
import { OpfsIoErrorCode } from "../vfs/diskfs/opfs-io-errors.js"
import { runtimeOpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import {
  installOpfsIoWorker,
  OpfsIoWorkerEngine,
  type OpfsIoRequest,
  type OpfsIoResponse,
} from "../vfs/diskfs/opfs-io-worker.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  OpfsIoKind,
  opfsExtentFileName,
} from "../vfs/diskfs/opfs-layout.js"
import { MIN_RUNTIME_OPFS_HANDLES, OpfsMessage } from "../vfs/diskfs/opfs-messages.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { Errno } from "../vfs/errno.js"
import { OwnerLossReason } from "../vfs/runtime-error.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import { volumeDir } from "./fixtures/cleared-origin.js"
import type { FakeOpfsDirectory } from "../../../tools/waffle-sim/origin/opfs.ts"
import { openOpfsVolume } from "./fixtures/opfs-volume.js"
import { testOpfsWorker } from "./fixtures/opfs-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)
const EXTENT_ZERO = opfsExtentFileName(0)
/** Each is on disk before the next one starts, so a crash leaves a state that opens again. */
const FORMAT_FLUSHES = [DISKFS_OPFS_META, EXTENT_ZERO, DISKFS_OPFS_META, DISKFS_OPFS_META]
const HANDOFF_MS = 1_000
const TORN_SLOT_BYTES = 512
const PARTIAL_TOKEN_BYTES = 8
const OPEN_TOKEN_FILL = 0x42
const LOST = { ok: false, code: OpfsIoErrorCode.STORAGE_LOST }

async function withOpfsDisk<T>(
  dirName: string,
  create: boolean,
  run: (disk: OpfsExtentDisk) => Promise<T>,
): Promise<T> {
  const owner = runtimeOpfsIoHost.owner({ opfsIo: testOpfsWorker })
  const lease = await owner.open(MIN_RUNTIME_OPFS_HANDLES + 2)
  try {
    const disk = await OpfsExtentDisk.open({
      port: lease.opfsPort,
      dirName,
      incarnation: 1,
      create,
      maxHandles: lease.maxHandles,
      handoffMs: HANDOFF_MS,
    })
    try {
      return await run(disk)
    } finally {
      await disk.close()
    }
  } finally {
    await owner.stop(false)
  }
}

function makeOpenRequest(dirName: string, tokenFill = OPEN_TOKEN_FILL): OpfsIoRequest {
  return {
    id: 1,
    incarnation: 1,
    kind: OpfsIoKind.OPEN,
    dirName,
    create: true,
    readOnly: false,
    maxHandles: MIN_RUNTIME_OPFS_HANDLES + 1,
    handoffMs: HANDOFF_MS,
    openToken: new Uint8Array(OPEN_INTENT_BYTES).fill(tokenFill).buffer,
  }
}

function sendPortRequest(port: MessagePort, req: OpfsIoRequest): Promise<OpfsIoResponse> {
  return new Promise((resolve) => {
    const onMessage = (event: MessageEvent<OpfsIoResponse>) => {
      if (event.data.id !== req.id) return
      port.removeEventListener("message", onMessage)
      resolve(event.data)
    }
    port.addEventListener("message", onMessage)
    port.start()
    port.postMessage(req)
  })
}

function hookFirstFileLookup(dir: FakeOpfsDirectory, name: string, onFound: () => void) {
  const find = dir.getFileHandle.bind(dir)
  let hits = 0
  dir.getFileHandle = async (...args) => {
    const file = await find(...args)
    if (args[0] === name && ++hits === 1) onFound()
    return file
  }
  return () => hits
}

function installScopeHarness() {
  const scope: { onmessage: ((event: MessageEvent) => void) | null } = { onmessage: null }
  installOpfsIoWorker(scope)
  const ioChannel = new MessageChannel()
  const trimChannel = new MessageChannel()
  cleanup.push(() => {
    ioChannel.port1.close()
    ioChannel.port2.close()
    trimChannel.port1.close()
    trimChannel.port2.close()
  })
  return { scope, ioChannel, trimChannel }
}

test("fresh OPFS volume format uses exactly 4 flushes: its marker, e0, the superblock and the open token", async () => {
  const storage = withBrowserStorage()
  const flushes: string[] = []
  const events: string[] = []
  let extentWrites = 0

  storage.hooks.onGetFile = (path, create) => {
    if (path.endsWith(`/${EXTENT_ZERO}`)) events.push(`get:${EXTENT_ZERO}:${create}`)
  }
  storage.hooks.onOpenSyncAccessHandle = (path) => {
    if (path.endsWith(`/${EXTENT_ZERO}`)) events.push(`open:${EXTENT_ZERO}`)
  }
  storage.hooks.write = (name) => {
    events.push(`write:${name}`)
    if (name === EXTENT_ZERO) extentWrites += 1
  }
  storage.hooks.flush = (name) => {
    flushes.push(name)
    events.push(`flush:${name}`)
  }

  await withOpfsDisk("fresh-4-flushes", true, async (disk) => {
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
    await driver.release()
  })

  expect(flushes).toEqual(FORMAT_FLUSHES)
  expect(extentWrites).toBe(1)
  const firstMetaFlush = events.indexOf(`flush:${DISKFS_OPFS_META}`)
  const extentCreate = events.indexOf(`get:${EXTENT_ZERO}:true`)
  const extentOpen = events.indexOf(`open:${EXTENT_ZERO}`)
  const extentFlush = events.indexOf(`flush:${EXTENT_ZERO}`)
  const superblockWrite = events.indexOf(`write:${DISKFS_OPFS_META}`, extentFlush)
  const superblockFlush = events.indexOf(`flush:${DISKFS_OPFS_META}`, extentFlush)
  const tokenWrite = events.lastIndexOf(`write:${DISKFS_OPFS_META}`)

  expect(firstMetaFlush).toBeGreaterThan(-1)
  expect(extentCreate).toBeGreaterThan(firstMetaFlush)
  expect(extentOpen).toBeGreaterThan(extentCreate)
  expect(extentFlush).toBeGreaterThan(extentOpen)
  expect(superblockWrite).toBeGreaterThan(extentFlush)
  expect(superblockFlush).toBeGreaterThan(superblockWrite)
  expect(tokenWrite).toBeGreaterThan(superblockFlush)

  // Verify the formatted volume reopens cleanly without reformatting.
  await withOpfsDisk("fresh-4-flushes", false, async (disk) => {
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: false, autoGc: false })
    expect(driver.currentCommitSequence).toBe(1n)
    await driver.release()
  })
})

test("opening a finished volume reads meta once: its size and its bytes", async () => {
  const storage = withBrowserStorage()
  const dir = "read-once"
  await withOpfsDisk(dir, true, async (disk) => {
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
    await driver.release()
  })
  const reads: string[] = []
  storage.hooks.read = (name) => reads.push(name)
  const engine = new OpfsIoWorkerEngine()
  expect((await engine.handle(makeOpenRequest(dir))).response).toMatchObject({ ok: true })
  expect(reads).toEqual([DISKFS_OPFS_META, DISKFS_OPFS_META])
})

test("full OPFS filesystem mount formats with 4 flushes and persists writes across reopen", async () => {
  const storage = withBrowserStorage()
  const flushes: string[] = []
  storage.hooks.flush = (name) => flushes.push(name)

  const first = openOpfsVolume(cleanup, "fresh-mount-4-flushes")
  await first.fs.ready()
  expect(flushes).toEqual(FORMAT_FLUSHES)
  await first.fs.writeFile("/hello.txt", "synced")
  await first.fs.sync()
  await first.fs.dispose()

  const second = openOpfsVolume(cleanup, "fresh-mount-4-flushes")
  await second.fs.ready()
  expect(new TextDecoder().decode(await second.fs.readFile("/hello.txt"))).toBe("synced")
})

test("empty meta replacement between meta open and e0 open loses startup, releases grant and lock, and never reaches ready", async () => {
  const storage = withBrowserStorage()
  const dir = "empty-meta-between-open-and-e0"
  const volume = await volumeDir(storage, dir)
  const disks = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!
  const reservedBefore = runtimeOpfsIoHost.reservedHandles
  let observedReserved = reservedBefore
  let reachedReady = false

  const found = hookFirstFileLookup(volume, EXTENT_ZERO, () => {
    observedReserved = runtimeOpfsIoHost.reservedHandles
    disks.evict(dir)
    disks.addDirectory(dir)
    disks.peekDirectory(dir)!.setFile(DISKFS_OPFS_META, new Uint8Array())
  })

  const { fs, losses } = openOpfsVolume(cleanup, dir)
  fs.onStateChange = (state) => {
    if (state.status === "ready") reachedReady = true
  }

  expect(await rejection(fs.ready())).toBeInstanceOf(VfsOwnerLostError)
  expect(found()).toBe(1)
  expect(reachedReady).toBe(false)
  expect(fs.state.status).toBe("failed")
  expect(observedReserved).toBeGreaterThan(reservedBefore)
  expect(runtimeOpfsIoHost.reservedHandles).toBe(reservedBefore)
  expect(storage.locks.held(workspaceLockName(dir))).toBe(false)
  expect(losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
  expect(storage.openedSyncHandles).toEqual([`${DISKFS_OPFS_ROOT}/${dir}/${DISKFS_OPFS_META}`])
  const replaced = disks.peekDirectory(dir)!
  expect(replaced.peekFile(DISKFS_OPFS_META)).toEqual(new Uint8Array())
  expect(replaced.hasFile(EXTENT_ZERO)).toBe(false)
})

test("WRITE_RUNS with createExtents rejects empty meta replacement and bucket clear without opening e0", async () => {
  const storage = withBrowserStorage()
  const dir = "write-runs-create-cleared"
  const engine = new OpfsIoWorkerEngine()
  expect((await engine.handle(makeOpenRequest(dir))).response).toMatchObject({ ok: true })
  const disks = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!
  const volume = disks.peekDirectory(dir)!
  const found = hookFirstFileLookup(volume, EXTENT_ZERO, () => {
    storage.opfs.clearBucket()
    storage.opfs.addDirectory("fresh-after-clear")
  })

  const res = (
    await engine.handle({
      id: 2,
      incarnation: 1,
      kind: OpfsIoKind.WRITE_RUNS,
      runs: [{ extent: 0, startBlock: 0, bytes: new Uint8Array(BLOCK_SIZE).fill(9).buffer }],
      createExtents: [0],
    })
  ).response

  expect(found()).toBe(1)
  expect(res).toMatchObject(LOST)
  expect(storage.openedSyncHandles).toEqual([`${DISKFS_OPFS_ROOT}/${dir}/${DISKFS_OPFS_META}`])
  expect(storage.opfs.originBroken).toBe(false)
  expect(storage.opfs.hasDirectory("fresh-after-clear")).toBe(true)
})

test("missing newly created e0 entry rejects before root publication and leaves next mount clean", async () => {
  const storage = withBrowserStorage()
  const dir = "evicted-e0-on-create"
  const volume = await volumeDir(storage, dir)
  const reservedBefore = runtimeOpfsIoHost.reservedHandles
  let evicted = false
  let reachedReady = false

  storage.hooks.onSyncHandleOpened = (path) => {
    if (!evicted && path.endsWith(`/${EXTENT_ZERO}`)) {
      evicted = true
      volume.evict(EXTENT_ZERO)
    }
  }

  const first = openOpfsVolume(cleanup, dir)
  first.fs.onStateChange = (state) => {
    if (state.status === "ready") reachedReady = true
  }

  expect(await rejection(first.fs.ready())).toBeInstanceOf(Error)
  expect(evicted).toBe(true)
  expect(reachedReady).toBe(false)
  expect(first.fs.state.status).toBe("failed")
  expect(runtimeOpfsIoHost.reservedHandles).toBe(reservedBefore)
  expect(storage.locks.held(workspaceLockName(dir))).toBe(false)

  // Neither superblock slot was published when e0 vanished before verification.
  const metaBytes = storage.opfs
    .peekDirectory(DISKFS_OPFS_ROOT)!
    .peekDirectory(dir)!
    .peekFile(DISKFS_OPFS_META)!
  expect(isAllZeroBytes(metaBytes.subarray(0, BLOCK_SIZE))).toBe(true)
  expect(isAllZeroBytes(metaBytes.subarray(BLOCK_SIZE, BLOCK_SIZE * 2))).toBe(true)

  // Next mount formats cleanly and persists subsequent writes.
  const second = openOpfsVolume(cleanup, dir)
  await second.fs.ready()
  await second.fs.writeFile("/recovered.txt", "ok")
  await second.fs.sync()
  await second.fs.dispose()

  const third = openOpfsVolume(cleanup, dir)
  await third.fs.ready()
  expect(new TextDecoder().decode(await third.fs.readFile("/recovered.txt"))).toBe("ok")
})

test.each([
  ["marker meta flush", 1],
  ["extent data flush", 2],
  ["superblock meta flush", 3],
  ["open-token meta flush", 4],
] as const)(
  "flush failure at step %s (%d) faults the volume and preserves pre-superblock durability",
  async (_label, failAt) => {
    const storage = withBrowserStorage()
    const dir = `flush-fail-${failAt}`
    let flushCount = 0
    storage.hooks.flush = () => {
      flushCount += 1
      if (flushCount === failAt) throw new DOMException("flush I/O failure", "UnknownError")
    }

    await withOpfsDisk(dir, true, async (disk) => {
      const error = await rejection(DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false }))
      expect(error).toBeInstanceOf(Error)
      expect(disk.faulted).toBe(true)
      expect(
        await rejection(disk.write({ extent: 0, block: 0 }, new Uint8Array(BLOCK_SIZE))),
      ).toMatchObject({ errno: Errno.EIO })
    })

    storage.hooks.flush = undefined
    const metaBytes = storage.opfs
      .peekDirectory(DISKFS_OPFS_ROOT)!
      .peekDirectory(dir)!
      .peekFile(DISKFS_OPFS_META)!

    if (failAt === 1) {
      expect(
        storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!.peekDirectory(dir)!.hasFile(EXTENT_ZERO),
      ).toBe(false)
    }
    if (failAt <= 2) {
      // Neither superblock slot was written before extent flush completed.
      expect(isAllZeroBytes(metaBytes.subarray(0, BLOCK_SIZE))).toBe(true)
      expect(isAllZeroBytes(metaBytes.subarray(BLOCK_SIZE, BLOCK_SIZE * 2))).toBe(true)
      await withOpfsDisk(dir, false, async (disk) => {
        expect(
          await rejection(DiskfsDriver.open(disk, { formatIfEmpty: false, autoGc: false })),
        ).toBeInstanceOf(CorruptDiskError)
      })
      await withOpfsDisk(dir, false, async (disk) => {
        const recovered = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
        expect(recovered.currentCommitSequence).toBe(1n)
        await recovered.release()
      })
      return
    }
    // Steps 3 and 4 (superblock and token flush failure): e0 was already durably flushed.
    // Case A: the written superblock slot survived on disk -> clean reopen at commit 1.
    await withOpfsDisk(dir, false, async (disk) => {
      const recovered = await DiskfsDriver.open(disk, { formatIfEmpty: false, autoGc: false })
      expect(recovered.currentCommitSequence).toBe(1n)
      await recovered.release()
    })
    // The superblock is on disk before the token is written, so no crash loses it any more.
    if (failAt > 3) return
    // Case B: the unflushed superblock slot was lost on crash -> empty slots stay corrupt under
    // formatIfEmpty: false and cleanly reformat under formatIfEmpty: true.
    const metaAfterLostSlot = new Uint8Array(metaBytes)
    metaAfterLostSlot.fill(0, 0, BLOCK_SIZE * 2)
    storage.opfs
      .peekDirectory(DISKFS_OPFS_ROOT)!
      .peekDirectory(dir)!
      .setFile(DISKFS_OPFS_META, metaAfterLostSlot)
    await withOpfsDisk(dir, false, async (disk) => {
      expect(
        await rejection(DiskfsDriver.open(disk, { formatIfEmpty: false, autoGc: false })),
      ).toBeInstanceOf(CorruptDiskError)
    })
    await withOpfsDisk(dir, false, async (disk) => {
      const recovered = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
      expect(recovered.currentCommitSequence).toBe(1n)
      await recovered.release()
    })
  },
)

test("MetaImage records partial writes and torn partial meta slots stay invalid to formatIfEmpty", async () => {
  const storage = withBrowserStorage()
  const initial = new Uint8Array(0)
  const image = MetaImage.read({
    getSize: () => initial.byteLength,
    read: () => 0,
  })
  const token = new Uint8Array(OPEN_INTENT_BYTES).fill(OPEN_TOKEN_FILL)
  image.wrote(token, OPEN_INTENT_OFFSET, PARTIAL_TOKEN_BYTES)

  const partialBytes = new Uint8Array(OPEN_INTENT_OFFSET + PARTIAL_TOKEN_BYTES)
  partialBytes.set(token.subarray(0, PARTIAL_TOKEN_BYTES), OPEN_INTENT_OFFSET)
  expect(await image.movedFrom({ getFile: async () => new Blob([partialBytes]) as File })).toBe(
    false,
  )
  expect(await image.movedFrom({ getFile: async () => new Blob([new Uint8Array()]) as File })).toBe(
    true,
  )

  // A physically torn partial slot (1..4095 bytes of zeros) must NEVER appear empty to formatIfEmpty.
  const dir = "torn-partial-meta"
  const volume = await volumeDir(storage, dir)
  volume.setFile(DISKFS_OPFS_META, new Uint8Array(TORN_SLOT_BYTES))

  const engine = new OpfsIoWorkerEngine()
  const opened = (await engine.handle(makeOpenRequest(dir))).response
  expect(opened.ok).toBe(true)
  if (opened.ok) {
    const slot0 = new Uint8Array(opened.slots![0])
    expect(slot0.every((byte) => byte === 0xff)).toBe(true)
  }
  expect(
    (await engine.handle({ id: 2, incarnation: 1, kind: OpfsIoKind.DETACH, stamp: false }))
      .response,
  ).toMatchObject({ ok: true })

  await withOpfsDisk(dir, false, async (disk) => {
    expect(
      await rejection(DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })),
    ).toBeInstanceOf(CorruptDiskError)
  })
})

test("ATTACH attaches ports before invoking read-only getDirectory hint and never caches handle across clear", async () => {
  const storage = withBrowserStorage()
  const { scope, ioChannel, trimChannel } = installScopeHarness()
  let getDirCalls = 0
  let portsAttachedAtHint = false

  storage.setGetDirectory(() => {
    getDirCalls += 1
    if (getDirCalls === 1) {
      portsAttachedAtHint =
        ioChannel.port2.onmessage !== null && trimChannel.port2.onmessage !== null
    }
    return Promise.resolve(storage.opfs.handle())
  })

  scope.onmessage!(
    new MessageEvent("message", {
      data: { type: OpfsMessage.ATTACH, port: ioChannel.port2, trims: trimChannel.port2 },
    }),
  )

  expect(getDirCalls).toBe(1)
  expect(portsAttachedAtHint).toBe(true)

  // Clear the bucket after ATTACH: OPEN must fetch a fresh root and never reuse the hint's handle.
  storage.opfs.clearBucket()
  const opened = await sendPortRequest(ioChannel.port1, makeOpenRequest("post-clear-after-attach"))
  expect(opened).toMatchObject({ ok: true })
  expect(getDirCalls).toBeGreaterThan(1)
  expect(storage.opfs.originBroken).toBe(false)
})

test.each(["sync-throw", "async-reject", "storage-getter-throw"] as const)(
  "ATTACH warm-up hint contains %s while keeping attached ports functional",
  async (mode) => {
    const storage = withBrowserStorage()
    const { scope, ioChannel, trimChannel } = installScopeHarness()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", onUnhandled)
    cleanup.push(() => process.off("unhandledRejection", onUnhandled))

    const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator")
    if (mode === "sync-throw") {
      storage.setGetDirectory(() => {
        throw new DOMException("sync denied", "SecurityError")
      })
    } else if (mode === "async-reject") {
      storage.setGetDirectory(() =>
        Promise.reject(new DOMException("async denied", "SecurityError")),
      )
    } else {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          get storage() {
            throw new DOMException("storage getter denied", "SecurityError")
          },
        },
      })
    }

    expect(() => {
      scope.onmessage!(
        new MessageEvent("message", {
          data: { type: OpfsMessage.ATTACH, port: ioChannel.port2, trims: trimChannel.port2 },
        }),
      )
    }).not.toThrow()

    // Flush microtasks so any uncontained rejection would trigger unhandledRejection.
    await Bun.sleep(10)
    expect(unhandled).toEqual([])

    if (mode === "storage-getter-throw" && savedNavigator) {
      Object.defineProperty(globalThis, "navigator", savedNavigator)
    } else {
      storage.setGetDirectory(undefined)
    }

    const opened = await sendPortRequest(ioChannel.port1, makeOpenRequest(`hint-contained-${mode}`))
    expect(opened).toMatchObject({ ok: true })
  },
)
