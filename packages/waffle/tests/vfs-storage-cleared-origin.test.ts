import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { OPEN_INTENT_BYTES } from "../vfs/diskfs/format.js"
import { OpfsIoErrorCode } from "../vfs/diskfs/opfs-io-errors.js"
import { runtimeOpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import {
  attachOpfsIoWorkerPort,
  OpfsIoWorkerEngine,
  type OpfsIoRequest,
} from "../vfs/diskfs/opfs-io-worker.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_RESERVE,
  DISKFS_OPFS_ROOT,
  OpfsIoKind,
  opfsExtentFileName,
  WORKSPACE_CATALOG_DIR,
  workspaceCatalogSlotName,
} from "../vfs/diskfs/opfs-layout.js"
import { MIN_RUNTIME_OPFS_HANDLES, OpfsMessage } from "../vfs/diskfs/opfs-messages.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { OwnerLossReason, VfsError } from "../vfs/runtime-error.js"
import { VfsErrorCode } from "../vfs/shared/error-code.js"
import { removeOpfsVolumeDirectory } from "../vfs/public/browser-workspace-disk.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import { RuntimeStartupStage } from "../vfs/shared/startup-stage.js"
import { BLOCK_SIZE, DriverKind } from "../vfs/types.js"
import { installVfsKernelWorker } from "../vfs/worker/kernel-worker.js"
import { KernelRequestType, type HoldKernelLifetime } from "../vfs/worker/protocol.js"
import { WorkerLifetimeType } from "../core/worker-exit-lock.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import {
  breakOrigin,
  CLEARS,
  clearAfterFirstRemoval,
  clearOnFirstContention,
  fakeDirectory,
  holdFile,
  volumeDir,
} from "./fixtures/cleared-origin.js"
import type { FakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import type { FakeOpfsDirectory } from "../../../tools/waffle-sim/origin/opfs.ts"
import { failedState, lockReleased, openOpfsVolume } from "./fixtures/opfs-volume.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)
const dec = new TextDecoder()
/** Long enough that a handle held for the whole test is still waited on when storage is cleared. */
const HANDOFF_MS = 10_000
/** The extent another handle holds while the volume waits for it. */
const HELD_EXTENT = 5
const LOST = { ok: false, code: OpfsIoErrorCode.STORAGE_LOST }
const BROKEN_ORIGIN = "the state had changed since it was read from disk"

function invalidState(): DOMException {
  return new DOMException(BROKEN_ORIGIN, "InvalidStateError")
}

const ignore = (): void => {}

const open = (name: string) => openOpfsVolume(cleanup, name)

/** Requests to one I/O Worker engine, numbered in order, all of its first incarnation. */
function engineRequests(engine = new OpfsIoWorkerEngine()) {
  let id = 0
  return async (body: Record<string, unknown>) =>
    (await engine.handle({ id: ++id, incarnation: 1, ...body } as OpfsIoRequest)).response
}

function openRequest(dir: string) {
  return {
    kind: OpfsIoKind.OPEN,
    dirName: dir,
    create: true,
    readOnly: false,
    maxHandles: MIN_RUNTIME_OPFS_HANDLES + 1,
    handoffMs: HANDOFF_MS,
    openToken: new Uint8Array(OPEN_INTENT_BYTES).fill(1).buffer,
  }
}

/** An I/O Worker engine with `dir` open and writable. */
async function openEngine(dir: string) {
  const request = engineRequests()
  expect(await request(openRequest(dir))).toMatchObject({ ok: true })
  return request
}

/** Let the lookup succeed, then change storage before delivering that very handle. */
function afterLookup(dir: FakeOpfsDirectory, name: string, change: () => void) {
  const find = dir.getFileHandle.bind(dir)
  let found = 0
  dir.getFileHandle = async (...args) => {
    const file = await find(...args)
    if (args[0] === name && ++found === 1) change()
    return file
  }
  return () => found
}

const PROVISION = { kind: OpfsIoKind.PROVISION, extent: 3 }
const EXTENT = opfsExtentFileName(PROVISION.extent)

/** Interrupt verification after the first block reaches a new extent. */
async function loseWrittenExtent(
  interrupt: (storage: FakeBrowserStorage, volume: FakeOpfsDirectory) => void,
) {
  const storage = withBrowserStorage()
  const dir = "cleared-after-write"
  const engine = new OpfsIoWorkerEngine()
  const request = engineRequests(engine)
  expect(await request(openRequest(dir))).toMatchObject({ ok: true })
  const volume = await volumeDir(storage, dir)
  const closed: string[] = []
  const reads: string[] = []
  let written: number | undefined
  storage.hooks.close = (file) => closed.push(file)
  storage.hooks.onGetFile = (path, create) => {
    if (create || !path.endsWith(`/${EXTENT}`)) return
    storage.hooks.onGetFile = undefined
    written = volume.peekFile(EXTENT)?.length
    storage.hooks.onReadFile = (file) => reads.push(file)
    interrupt(storage, volume)
  }

  const { extent } = PROVISION
  const answer = await request({
    kind: OpfsIoKind.WRITE_RUNS,
    runs: [{ extent, startBlock: 0, bytes: new ArrayBuffer(BLOCK_SIZE) }],
    createExtents: [extent],
  })
  expect(written).toBe(BLOCK_SIZE)
  return { answer, closed, reads, request, engine, storage }
}

const CHECK = { kind: OpfsIoKind.CHECK }

test("clearing site files after an extent write loses storage without closing the handle", async () => {
  const { answer, closed, request } = await loseWrittenExtent(({ opfs }) => opfs.clearFiles())
  expect(answer).toMatchObject(LOST)
  expect(await request(CHECK)).toMatchObject(LOST)
  expect(closed).toEqual([])
})

test("losing just the written extent closes its handle and keeps the volume", async () => {
  const { answer, closed, request } = await loseWrittenExtent((_, volume) => volume.evict(EXTENT))
  expect(answer).toMatchObject({ ok: false, code: OpfsIoErrorCode.EIO })
  expect(await request(CHECK)).toMatchObject({ ok: true })
  expect(closed).toEqual([EXTENT])
})

test("a replacement bucket after an extent write is never read through the old root", async () => {
  const saved = new Uint8Array([5, 8])
  const { answer, closed, reads, request, storage } = await loseWrittenExtent(({ opfs }) => {
    opfs.clearBucket()
    opfs.setFile("replacement", saved)
  })
  expect(answer).toMatchObject(LOST)
  expect(await request(CHECK)).toMatchObject(LOST)
  expect(reads).toEqual([])
  expect(closed).toEqual([])
  expect(storage.opfs.peekFile("replacement")).toEqual(saved)
})

test("a failed root comparison after an extent write blocks cleanup until identity is proven", async () => {
  const { answer, closed, reads, request, engine, storage } = await loseWrittenExtent(
    (site, volume) => {
      volume.evict(EXTENT)
      site.setGetDirectory(() => Promise.reject(invalidState()))
    },
  )
  const failed = { ok: false, code: OpfsIoErrorCode.EIO }
  expect(answer).toMatchObject(failed)
  expect(await engine.trim(MIN_RUNTIME_OPFS_HANDLES)).toBe(OpfsMessage.TRIM_DEFERRED)
  expect(await request(CHECK)).toMatchObject(failed)
  expect(
    await request({ kind: OpfsIoKind.READ, extent: PROVISION.extent, block: 0 }),
  ).toMatchObject(failed)
  expect(await request({ kind: OpfsIoKind.DETACH, stamp: false })).toMatchObject(failed)
  expect(reads).toEqual([])
  expect(closed).toEqual([])

  storage.setGetDirectory(undefined)
  expect(await request(CHECK)).toMatchObject({ ok: true })
  expect(closed).toEqual([])
  expect(await request(PROVISION)).toMatchObject({ ok: true })
  expect(closed).toEqual([EXTENT])
})

test("a clear followed by a failed comparison leaves the extent for Worker retirement", async () => {
  const { answer, closed, reads, request, storage } = await loseWrittenExtent((site) => {
    site.opfs.clearBucket()
    site.setGetDirectory(() => Promise.reject(new DOMException("denied", "SecurityError")))
  })
  expect(answer).toMatchObject({ ok: false, code: OpfsIoErrorCode.STORAGE_UNAVAILABLE })
  storage.setGetDirectory(undefined)
  expect(await request(CHECK)).toMatchObject(LOST)
  expect(reads).toEqual([])
  expect(closed).toEqual([])
})

test("a failed write cannot probe meta through a replaced bucket during error classification", async () => {
  const storage = withBrowserStorage()
  const request = await openEngine("write-replaced")
  expect(await request(PROVISION)).toMatchObject({ ok: true })
  const before = storage.readFiles.length
  storage.hooks.write = () => {
    storage.opfs.clearBucket()
    throw invalidState()
  }
  const run = { extent: PROVISION.extent, startBlock: 0, bytes: new ArrayBuffer(BLOCK_SIZE) }
  expect(await request({ kind: OpfsIoKind.WRITE_RUNS, runs: [run] })).toMatchObject(LOST)
  expect(storage.readFiles).toHaveLength(before)
})

test.each([
  [EXTENT, PROVISION],
  [DISKFS_OPFS_RESERVE, { kind: OpfsIoKind.HOLD_RESERVE, bytes: BLOCK_SIZE }],
  [DISKFS_OPFS_RESERVE, { kind: OpfsIoKind.HOLD_RESERVE, bytes: { atLeast: BLOCK_SIZE } }],
] as const)("a clear after finding %s prevents even its first sync open", async (name, body) => {
  const storage = withBrowserStorage()
  const dir = "cleared-before-open"
  const request = await openEngine(dir)
  const volume = await volumeDir(storage, dir)
  const meta = `${DISKFS_OPFS_ROOT}/${dir}/${DISKFS_OPFS_META}`
  const found = afterLookup(volume, name, () => {
    storage.opfs.clearBucket()
    storage.opfs.addDirectory("replacement")
  })
  const closed: string[] = []
  storage.hooks.close = (file) => closed.push(file)

  const answer = await request(body)
  expect(found()).toBe(1)
  expect(storage.openedSyncHandles).toEqual([meta])
  expect(answer).toMatchObject(LOST)
  expect(await request({ kind: OpfsIoKind.READ_META, slot: 0 })).toMatchObject(LOST)
  // Only the initial meta open and the pre-lookup check read a file, both before the clear.
  expect(storage.readFiles).toEqual([meta, meta])
  expect(closed).toEqual([])
  expect(storage.opfs.originBroken).toBe(false)
  expect(storage.opfs.hasDirectory(DISKFS_OPFS_ROOT)).toBe(false)
  expect(storage.opfs.hasDirectory("replacement")).toBe(true)
})

test("a volume removed as its first extent lookup returns releases its handle grant and workspace lock", async () => {
  const storage = withBrowserStorage()
  const dir = "removed-during-startup"
  const volume = await volumeDir(storage, dir)
  const disks = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!
  const before = runtimeOpfsIoHost.reservedHandles
  let held = before
  const found = afterLookup(volume, opfsExtentFileName(0), () => {
    held = runtimeOpfsIoHost.reservedHandles
    disks.evict(dir)
  })
  const { fs, losses } = open(dir)
  expect(await rejection(fs.ready())).toBeInstanceOf(VfsOwnerLostError)
  expect(found()).toBe(1)
  expect(held).toBeGreaterThan(before)
  expect(runtimeOpfsIoHost.reservedHandles).toBe(before)
  expect(storage.locks.held(workspaceLockName(dir))).toBe(false)
  expect(losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
  expect(storage.openedSyncHandles).toEqual([`${DISKFS_OPFS_ROOT}/${dir}/${DISKFS_OPFS_META}`])
  expect(disks.hasDirectory(dir)).toBe(false)
})

test("a volume replaced in the same bucket before an extent lookup returns loses its lease", async () => {
  const storage = withBrowserStorage()
  const dir = "replaced-before-open"
  const request = await openEngine(dir)
  const disks = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!
  const volume = disks.peekDirectory(dir)!
  const found = afterLookup(volume, EXTENT, () => {
    const foreign = volume.peekFile(DISKFS_OPFS_META)!
    foreign.fill(7)
    disks.evict(dir)
    disks.addDirectory(dir)
    disks.peekDirectory(dir)!.setFile(DISKFS_OPFS_META, foreign)
  })

  const answer = await request(PROVISION)
  expect(found()).toBe(1)
  expect(storage.openedSyncHandles).toEqual([`${DISKFS_OPFS_ROOT}/${dir}/${DISKFS_OPFS_META}`])
  expect(answer).toMatchObject(LOST)
  expect(volume.peekFile(EXTENT)).toHaveLength(0)
  expect(disks.peekDirectory(dir)!.hasFile(EXTENT)).toBe(false)
})

test.each([
  [DISKFS_OPFS_META, [DISKFS_OPFS_ROOT, "missing-meta"], openRequest("missing-meta")],
  [
    workspaceCatalogSlotName(0),
    [WORKSPACE_CATALOG_DIR],
    { kind: OpfsIoKind.CATALOG_WRITE, slot: 0, bytes: new ArrayBuffer(8), handoffMs: HANDOFF_MS },
  ],
] as const)("a removed %s is never opened after its lookup succeeds", async (name, path, body) => {
  const storage = withBrowserStorage()
  const dir = await fakeDirectory(storage, path)
  const found = afterLookup(dir, name, () => dir.evict(name))
  const answer = await engineRequests()(body)
  expect(found()).toBe(1)
  expect(storage.openedSyncHandles).toEqual([])
  expect(answer).toMatchObject(LOST)
  expect(dir.hasFile(name)).toBe(false)
})

test.each([
  ["InvalidStateError", OpfsIoErrorCode.EIO],
  ["NotFoundError", OpfsIoErrorCode.EIO],
  ["SecurityError", OpfsIoErrorCode.STORAGE_UNAVAILABLE],
] as const)(
  "a failed root check after lookup (%s) neither reads the old file nor declares loss",
  async (name, code) => {
    const storage = withBrowserStorage()
    const dir = "unverified-before-open"
    const request = await openEngine(dir)
    const volume = await volumeDir(storage, dir)
    const found = afterLookup(volume, EXTENT, () => {
      storage.setGetDirectory(() => Promise.reject(new DOMException("cannot check", name)))
    })
    const meta = `${DISKFS_OPFS_ROOT}/${dir}/${DISKFS_OPFS_META}`
    expect(await request(PROVISION)).toMatchObject({ ok: false, code })
    expect(found()).toBe(1)
    expect(storage.openedSyncHandles).toEqual([meta])
    expect(storage.readFiles).toEqual([meta, meta])
    storage.setGetDirectory(undefined)
    expect(await request({ kind: OpfsIoKind.CHECK })).toMatchObject({ ok: true })
  },
)

test.each(["before", "during"])(
  "the browser closing the lease %s a failed root check takes precedence",
  async (when) => {
    const storage = withBrowserStorage()
    const dir = "closed-lease"
    const request = await openEngine(dir)
    const volume = await volumeDir(storage, dir)
    let checks = 0
    const unavailable = async () => {
      checks++
      if (when === "during") storage.opfs.clearAndSever()
      throw new DOMException("cannot check", "UnknownError")
    }
    afterLookup(volume, EXTENT, () => {
      if (when === "before") storage.opfs.clearAndSever()
      storage.setGetDirectory(unavailable)
    })

    expect(await request(PROVISION)).toMatchObject(LOST)
    expect(checks).toBe(when === "before" ? 0 : 1)
    expect(await request({ kind: OpfsIoKind.READ_META, slot: 0 })).toMatchObject(LOST)
    const meta = `${DISKFS_OPFS_ROOT}/${dir}/${DISKFS_OPFS_META}`
    expect(storage.openedSyncHandles).toEqual([meta])
    expect(storage.readFiles).toEqual([meta, meta])
  },
)

test("an inconclusive meta read after lookup preserves the volume and releases the only extent permit", async () => {
  const storage = withBrowserStorage()
  const dir = "unreadable-before-open"
  const request = engineRequests()
  const open = { ...openRequest(dir), maxHandles: MIN_RUNTIME_OPFS_HANDLES, handoffMs: 0 }
  expect(await request(open)).toMatchObject({ ok: true })
  const volume = await volumeDir(storage, dir)
  const meta = `${DISKFS_OPFS_ROOT}/${dir}/${DISKFS_OPFS_META}`
  const found = afterLookup(volume, EXTENT, () => {
    storage.hooks.onReadFile = (path) => {
      if (path === meta) throw new DOMException("cannot read meta", "NotReadableError")
    }
  })

  expect(await request(PROVISION)).toMatchObject({ ok: false, code: OpfsIoErrorCode.EIO })
  expect(found()).toBe(1)
  expect(storage.openedSyncHandles).toEqual([meta])
  storage.hooks.onReadFile = undefined
  expect(await request(PROVISION)).toMatchObject({ ok: true })
  const reads = storage.readFiles.length
  expect(
    await request({ kind: OpfsIoKind.READ, extent: PROVISION.extent, block: 0 }),
  ).toMatchObject({
    ok: true,
  })
  expect(storage.openedSyncHandles).toEqual([meta, `${DISKFS_OPFS_ROOT}/${dir}/${EXTENT}`])
  expect(storage.readFiles).toHaveLength(reads)
})

test("opening an uncached existing extent without eviction verifies meta once after lookup", async () => {
  const storage = withBrowserStorage()
  const dir = "read-once-under-cap"
  const request = await openEngine(dir)
  expect(await request(PROVISION)).toMatchObject({ ok: true })
  // Detach and reopen so e3 exists on disk without being cached, with free handle slots.
  expect(await request({ kind: OpfsIoKind.DETACH, stamp: false })).toMatchObject({ ok: true })
  expect(await request({ ...openRequest(dir), create: false })).toMatchObject({ ok: true })
  const meta = `${DISKFS_OPFS_ROOT}/${dir}/${DISKFS_OPFS_META}`
  const readsBefore = storage.readFiles.length
  const opensBefore = storage.openedSyncHandles.length

  expect(
    await request({ kind: OpfsIoKind.READ, extent: PROVISION.extent, block: 0 }),
  ).toMatchObject({ ok: true })
  expect(storage.readFiles.slice(readsBefore)).toEqual([meta])
  expect(storage.openedSyncHandles.slice(opensBefore)).toEqual([
    `${DISKFS_OPFS_ROOT}/${dir}/${EXTENT}`,
  ])
})

test.each([
  ["cleared before lookup (bucket)", "before", "clearBucket"],
  ["cleared before lookup (severed)", "before", "clearAndSever"],
  ["cleared after lookup", "after", "clearBucket"],
  ["replaced in same bucket before lookup", "before", "replaceWithExtent"],
  ["replaced in same bucket before lookup without extent", "before", "replaceEmpty"],
  ["replaced in same bucket after lookup", "after", "replaceWithExtent"],
] as const)(
  "an uncached existing-extent read without eviction loses the volume when %s",
  async (_, timing, mutation) => {
    const storage = withBrowserStorage()
    const dir = `read-loss-${timing}-${mutation}`
    const request = await openEngine(dir)
    expect(await request(PROVISION)).toMatchObject({ ok: true })
    expect(await request({ kind: OpfsIoKind.DETACH, stamp: false })).toMatchObject({ ok: true })
    expect(await request({ ...openRequest(dir), create: false })).toMatchObject({ ok: true })
    const disks = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!
    const volume = disks.peekDirectory(dir)!
    const apply = () => {
      if (mutation === "clearBucket") {
        storage.opfs.clearBucket()
        storage.opfs.addDirectory("replacement")
        return
      }
      if (mutation === "clearAndSever") {
        storage.opfs.clearAndSever()
        return
      }
      const foreign = volume.peekFile(DISKFS_OPFS_META)!
      foreign.fill(9)
      disks.evict(dir)
      disks.addDirectory(dir)
      const replaced = disks.peekDirectory(dir)!
      replaced.setFile(DISKFS_OPFS_META, foreign)
      if (mutation === "replaceWithExtent") replaced.setFile(EXTENT, new Uint8Array(BLOCK_SIZE))
    }
    const opensBefore = storage.openedSyncHandles.length
    const readsBefore = storage.readFiles.length
    const closed: string[] = []
    storage.hooks.close = (file) => closed.push(file)
    if (timing === "before") apply()
    else afterLookup(volume, EXTENT, apply)

    expect(
      await request({ kind: OpfsIoKind.READ, extent: PROVISION.extent, block: 0 }),
    ).toMatchObject(LOST)
    expect(storage.openedSyncHandles).toHaveLength(opensBefore)
    expect(closed).toEqual([])
    expect(storage.opfs.originBroken).toBe(false)
    if (timing === "after" && mutation === "clearBucket") {
      expect(storage.readFiles).toHaveLength(readsBefore)
    }
  },
)

describe.each(CLEARS)("as %s clears site data", (_engine, clear) => {
  test("a live volume after Clear site data is storage-lost, never breaks the origin, and opens again", async () => {
    const storage = withBrowserStorage()
    const first = open("cleared-live")
    await first.fs.ready()
    await first.fs.writeFile("/kept.txt", "kept")
    await first.fs.sync()
    const disks = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)
    const [volume] = disks ? await Array.fromAsync(disks.values()) : []
    if (!volume) throw new Error("No volume was created")
    clear(storage.opfs)

    await first.fs.writeFile("/after.txt", "after").catch(() => {})
    const error = await rejection(first.fs.sync())
    expect(error).toBeInstanceOf(VfsOwnerLostError)
    await failedState(first.fs)
    expect(first.losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
    expect(storage.opfs.originBroken).toBe(false)
    await first.fs.dispose()
    // The lost volume closes its handles on the old files, then lets the lock go, on its own.
    await lockReleased(storage, workspaceLockName(volume.name))

    const next = open("cleared-live")
    await next.fs.ready()
    await next.fs.writeFile("/fresh.txt", "fresh")
    await next.fs.sync()
    expect(dec.decode(await next.fs.readFile("/fresh.txt"))).toBe("fresh")
    expect(storage.opfs.originBroken).toBe(false)
  })

  test.each([
    ["an uncached extent provisioned", { kind: OpfsIoKind.PROVISION, extent: 3 }],
    ["an uncached extent read", { kind: OpfsIoKind.READ, extent: 2, block: 0 }],
    ["an extent reclaimed", { kind: OpfsIoKind.RECLAIM_EXTENT, extent: 0 }],
    ["a detach", { kind: OpfsIoKind.DETACH, stamp: true }],
    ["a storage check", { kind: OpfsIoKind.CHECK }],
    [
      "a checkpoint",
      {
        kind: OpfsIoKind.PUBLISH_ROOT,
        expectedSequence: "0",
        slot: 0,
        bytes: new Uint8Array(BLOCK_SIZE).buffer,
      },
    ],
  ])("%s after Clear site data is storage-lost and leaves the origin working", async (_, body) => {
    const storage = withBrowserStorage()
    const request = await openEngine("cleared-engine")
    // The handle cap keeps two extents open, so provisioning 0 last closes extent 2's handle.
    for (const extent of [2, 4, 0]) {
      expect(await request({ kind: OpfsIoKind.PROVISION, extent })).toMatchObject({ ok: true })
    }
    clear(storage.opfs)
    let closed = 0
    storage.hooks.close = () => (closed += 1)

    expect(await request(body)).toMatchObject(LOST)
    expect(storage.opfs.originBroken).toBe(false)
    // In a Chromium profile on disk, closing a handle on cleared storage never returns.
    expect(closed).toBe(0)
  })

  test("Clear site data during an extent's handoff wait ends it storage-lost without opening into the old storage", async () => {
    const storage = withBrowserStorage()
    const dir = "cleared-extent-wait"
    const request = await openEngine(dir)
    await holdFile(cleanup, await volumeDir(storage, dir), opfsExtentFileName(HELD_EXTENT))
    clearOnFirstContention(storage, clear)
    const attempts = storage.openedSyncHandles.length

    expect(await request({ kind: OpfsIoKind.PROVISION, extent: HELD_EXTENT })).toMatchObject(LOST)
    expect(storage.openedSyncHandles).toHaveLength(attempts + 1)
    expect(storage.opfs.originBroken).toBe(false)
  })

  test("Clear site data during meta's handoff wait ends the open storage-lost without opening into the old storage", async () => {
    const storage = withBrowserStorage()
    const dir = "cleared-meta-wait"
    await holdFile(cleanup, await volumeDir(storage, dir), DISKFS_OPFS_META)
    clearOnFirstContention(storage, clear)

    expect(await engineRequests()(openRequest(dir))).toMatchObject(LOST)
    expect(storage.opfs.originBroken).toBe(false)
  })

  test("Clear site data while an extent reclaim waits ends it storage-lost without removing through the old storage", async () => {
    const storage = withBrowserStorage()
    const dir = "cleared-reclaim-wait"
    const request = await openEngine(dir)
    await holdFile(cleanup, await volumeDir(storage, dir), opfsExtentFileName(HELD_EXTENT))
    const removalsSinceClear = clearAfterFirstRemoval(storage, clear)

    expect(await request({ kind: OpfsIoKind.RECLAIM_EXTENT, extent: HELD_EXTENT })).toMatchObject(
      LOST,
    )
    expect(removalsSinceClear()).toBe(0)
    expect(storage.opfs.originBroken).toBe(false)
  })

  test("Clear site data while a volume removal waits ends it without removing through the old storage", async () => {
    const storage = withBrowserStorage()
    const dir = "cleared-removal-wait"
    await holdFile(cleanup, await volumeDir(storage, dir), DISKFS_OPFS_META)
    const removalsSinceClear = clearAfterFirstRemoval(storage, clear)

    await removeOpfsVolumeDirectory(dir, HANDOFF_MS)
    expect(removalsSinceClear()).toBe(0)
    expect(storage.opfs.originBroken).toBe(false)
  })
})

test("a storage check ends a volume at once while a clear that waits for it blocks a file open", async () => {
  const storage = withBrowserStorage()
  const { port1: port, port2 } = new MessageChannel()
  cleanup.push(() => port.close())
  const answers = new Map<number, unknown>()
  const answered = async (id: number) => {
    while (!answers.has(id)) await Bun.sleep(1)
    return answers.get(id)
  }
  port.onmessage = ({ data }) => answers.set(data.id, data)
  attachOpfsIoWorkerPort(port2)
  const send = (id: number, body: object) => port.postMessage({ id, incarnation: 1, ...body })
  send(1, openRequest("stalled-clear"))
  expect(await answered(1)).toMatchObject({ ok: true })
  const opening = Promise.withResolvers<void>()
  storage.hooks.onGetFile = (path) => {
    if (!path.endsWith(opfsExtentFileName(0))) return
    storage.opfs.stallClear()
    opening.resolve()
  }
  send(2, { kind: OpfsIoKind.PROVISION, extent: 0 })
  await opening.promise
  send(3, { kind: OpfsIoKind.CHECK })
  expect(await answered(3)).toMatchObject(LOST)
  expect(answers.has(2)).toBe(false)
})

/** Start a volume behind another owner's lock, change the site's data, then free that lock. */
async function openedAcross(change: (storage: FakeBrowserStorage) => void) {
  const storage = withBrowserStorage()
  const name = "queued"
  const lock = workspaceLockName(name)
  const holder = Promise.withResolvers<void>()
  void storage.locks.request(lock, {}, () => holder.promise)
  const stages: RuntimeStartupStage[] = []
  const waiting = Promise.withResolvers<void>()
  const { fs, losses } = openOpfsVolume(cleanup, name, { onBusy: "wait" }, (stage) => {
    stages.push(stage)
    if (stage === RuntimeStartupStage.LockWaiting) waiting.resolve()
  })
  const ready = fs.ready().then(ignore, (error: unknown) => error)
  await waiting.promise
  change(storage)
  storage.openedSyncHandles.length = 0
  holder.resolve()
  return { storage, lock, stages, losses, failure: await ready }
}

test("a lock from before a clear that split the site opens no file", async () => {
  const { storage, lock, stages, losses, failure } = await openedAcross(({ opfs }) =>
    opfs.clearBucket(),
  )
  expect(failure).toBeInstanceOf(VfsOwnerLostError)
  expect(losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
  expect(stages).not.toContain(RuntimeStartupStage.LockAcquired)
  expect(storage.openedSyncHandles).toEqual([])
  await lockReleased(storage, lock)
})

/** A kernel Worker whose page asked it to hold its lifetime locks and has not sent `init`. */
function heldKernel(mountsDisk: boolean) {
  const posts: unknown[] = []
  const answered = Promise.withResolvers<void>()
  const scope: Parameters<typeof installVfsKernelWorker>[0] = {
    onmessage: null,
    postMessage(message) {
      posts.push(message)
      if ((message as { id?: number }).id === 1) answered.resolve()
    },
  }
  const kernel = installVfsKernelWorker(scope)
  cleanup.push(() => kernel.dispose())
  const send = (data: unknown) => scope.onmessage?.(new MessageEvent("message", { data }))
  const arm = { exit: "kernel-exit", anchors: [] }
  send({ type: WorkerLifetimeType.HOLD, arm, mountsDisk } satisfies HoldKernelLifetime)
  return { posts, answered: answered.promise, send }
}

test("a clear between a kernel's lifetime locks and its init is found", async () => {
  const { opfs, locks, openedSyncHandles } = withBrowserStorage()
  const { posts, answered, send } = heldKernel(true)
  opfs.clearBucket()
  const mounts = [{ type: DriverKind.DISKFS, at: "/", workspace: "early", backend: "opfs" }]
  send({ type: KernelRequestType.INIT, id: 1, config: { mounts } })
  await answered
  expect(posts).toContainEqual(
    expect.objectContaining({ type: "owner-lost", reason: OwnerLossReason.StorageLost }),
  )
  expect(posts).toContainEqual(expect.objectContaining({ id: 1, ok: false }))
  expect(openedSyncHandles).toEqual([])
  expect(locks.held(workspaceLockName("early"))).toBe(false)
})

test("a kernel without a disk never asks for the site's storage", () => {
  const storage = withBrowserStorage()
  let lookups = 0
  storage.setGetDirectory(() => {
    lookups += 1
    return Promise.resolve(storage.opfs.handle())
  })
  heldKernel(false)
  expect(lookups).toBe(0)
  heldKernel(true)
  expect(lookups).toBe(1)
})

test("a lock that outlives a clear of the files alone opens the workspace", async () => {
  const { stages, losses, failure } = await openedAcross(({ opfs }) => opfs.clearFiles())
  expect(failure).toBeUndefined()
  expect(losses).toEqual([])
  expect(stages).toContain(RuntimeStartupStage.StorageReady)
})

test("opening a volume in an origin a stale handle broke is STORAGE_RESTART_REQUIRED at the disks root", async () => {
  const storage = withBrowserStorage()
  await breakOrigin(storage)

  expect(await engineRequests()(openRequest("broken-open"))).toMatchObject({
    ok: false,
    code: OpfsIoErrorCode.STORAGE_RESTART_REQUIRED,
    detail: { name: "InvalidStateError", file: DISKFS_OPFS_ROOT },
  })
})

test.each([
  ["the volume directory", "onGetDirectory", (dir: string) => `${DISKFS_OPFS_ROOT}/${dir}`],
  ["meta", "onGetFile", (dir: string) => `${DISKFS_OPFS_ROOT}/${dir}/${DISKFS_OPFS_META}`],
] as const)(
  "InvalidStateError resolving %s after a successful listing is EIO naming it",
  async (_, hook, pathOf) => {
    const storage = withBrowserStorage()
    const dir = "broken-step"
    storage.hooks[hook] = (path: string) => {
      if (path === pathOf(dir)) throw invalidState()
    }

    expect(await engineRequests()(openRequest(dir))).toMatchObject({
      ok: false,
      code: OpfsIoErrorCode.EIO,
      detail: { name: "InvalidStateError", message: BROKEN_ORIGIN, file: pathOf(dir) },
    })
  },
)

test("a permanently stale directory is never retried and the next open uses the replacement", async () => {
  const storage = withBrowserStorage()
  const stale = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!
  let calls = 0
  stale.getDirectoryHandle = async () => {
    calls++
    storage.opfs.addDirectory(DISKFS_OPFS_ROOT)
    throw invalidState()
  }
  const request = engineRequests()
  expect(await request(openRequest("repaired"))).toMatchObject({
    ok: false,
    code: OpfsIoErrorCode.EIO,
  })
  expect(calls).toBe(1)
  expect(await request(openRequest("repaired"))).toMatchObject({ ok: true })
  expect(await request({ kind: OpfsIoKind.DETACH, stamp: false })).toMatchObject({ ok: true })
})

test("a stale catalog handle fails once and a new write uses the new directory", async () => {
  const storage = withBrowserStorage()
  storage.opfs.addDirectory(WORKSPACE_CATALOG_DIR)
  const stale = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
  let calls = 0
  stale.getFileHandle = async () => {
    calls++
    storage.opfs.addDirectory(WORKSPACE_CATALOG_DIR)
    throw invalidState()
  }
  const request = engineRequests()
  const bytes = new Uint8Array([7, 11])
  const write = {
    kind: OpfsIoKind.CATALOG_WRITE,
    slot: 0,
    bytes: bytes.buffer,
    handoffMs: HANDOFF_MS,
  }
  expect(await request(write)).toMatchObject({
    ok: false,
    code: OpfsIoErrorCode.EIO,
    detail: { file: `${WORKSPACE_CATALOG_DIR}/${workspaceCatalogSlotName(0)}` },
  })
  expect(calls).toBe(1)
  expect(await request(write)).toMatchObject({ ok: true })
  const current = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
  expect(current.peekFile(workspaceCatalogSlotName(0))).toEqual(bytes)
})

test("a catalog write in an origin a stale handle broke is STORAGE_RESTART_REQUIRED", async () => {
  const storage = withBrowserStorage()
  await breakOrigin(storage)

  expect(
    await engineRequests()({
      kind: OpfsIoKind.CATALOG_WRITE,
      slot: 0,
      bytes: new ArrayBuffer(8),
      handoffMs: HANDOFF_MS,
    }),
  ).toMatchObject({
    ok: false,
    code: OpfsIoErrorCode.STORAGE_RESTART_REQUIRED,
    detail: { name: "InvalidStateError", file: DISKFS_OPFS_ROOT },
  })
})

test("a filesystem opened in an origin a stale handle broke fails STORAGE_RESTART_REQUIRED with the browser's error", async () => {
  const storage = withBrowserStorage()
  await breakOrigin(storage)
  const { fs } = open("broken-filesystem")

  const error = await rejection(fs.ready())
  expect(error).toBeInstanceOf(VfsError)
  const { code, detail } = error as VfsError
  expect({ code, detail }).toMatchObject({
    code: VfsErrorCode.StorageRestartRequired,
    detail: { name: "InvalidStateError", file: DISKFS_OPFS_ROOT },
  })
  expect(detail?.message).toContain(BROKEN_ORIGIN)
})
