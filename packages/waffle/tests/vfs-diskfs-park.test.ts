import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { BLOCK_SIZE, Errno, VfsEngine } from "../vfs/index.js"
import { statfsOpenFile } from "../vfs/engine-wasi-ops.js"
import { StatfsFlag } from "../vfs/kernel/statfs.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import { expectErrno } from "./support/driver-conformance.js"
import {
  DiskfsDriver,
  OpfsExtentDisk,
  decodeSuperblockSlot,
  encodeSuperblockSlot,
} from "../vfs/diskfs/index.js"
import { OPEN_INTENT_BYTES, OPEN_INTENT_OFFSET } from "../vfs/diskfs/format.js"
import { ReattachVerdict } from "../vfs/diskfs/opfs-disk.js"
import { runtimeOpfsIoHost, type OpfsOwner } from "../vfs/diskfs/opfs-io-host.js"
import { OpfsIoWorkerEngine, type OpfsIoRequest } from "../vfs/diskfs/opfs-io-worker.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  OpfsIoKind,
  opfsExtentFileName,
} from "../vfs/diskfs/opfs-layout.js"
import {
  DEFAULT_HANDOFF_TIMEOUT_MS,
  MIN_RUNTIME_OPFS_HANDLES,
} from "../vfs/diskfs/opfs-messages.js"
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js"
import { FORMAT_WRITES, FormatWrite, metaAfter, watchMeta } from "./fixtures/first-format.js"
import { testOpfsWorker } from "./fixtures/opfs-worker.js"

const enc = new TextEncoder()
const dirName = "opfs-park"
/** A read-only compatible feature bit no release supports: the volume mounts read-only. */
const UNKNOWN_RO_COMPAT_FEATURE = 1 << 30

let storage: FakeBrowserStorage
let incarnation = 1
const cleanup: (() => unknown)[] = []

beforeEach(() => {
  storage = installFakeBrowserStorage()
})
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed())
    await Promise.resolve()
      .then(stop)
      .catch(() => {})
  storage.restore()
})

function readMeta(): Uint8Array | undefined {
  return storage.opfs
    .peekDirectory(DISKFS_OPFS_ROOT)
    ?.peekDirectory(dirName)
    ?.peekFile(DISKFS_OPFS_META)
}

async function writeMeta(bytes: Uint8Array): Promise<void> {
  const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
  const volume = await disks.getDirectoryHandle(dirName, { create: true })
  volume.setFile(DISKFS_OPFS_META, bytes)
}

function tokenOf(meta: Uint8Array | undefined): Uint8Array<ArrayBuffer> | undefined {
  if (!meta || meta.byteLength < OPEN_INTENT_OFFSET + OPEN_INTENT_BYTES) return undefined
  return new Uint8Array(meta.subarray(OPEN_INTENT_OFFSET, OPEN_INTENT_OFFSET + OPEN_INTENT_BYTES))
}

async function commitFile(driver: DiskfsDriver, file: number): Promise<void> {
  const stage = await driver.openFileStage({ mode: 0o644 })
  await driver.appendFileStage(stage, new Uint8Array(BLOCK_SIZE).fill(file + 1))
  await driver.commitFileStage(stage, 1n, enc.encode(`f${file}`))
}

interface Volume {
  readonly disk: OpfsExtentDisk
  readonly driver: DiskfsDriver
}

async function owner(): Promise<{
  owner: OpfsOwner
  lease: Awaited<ReturnType<OpfsOwner["open"]>>
}> {
  const opfs = runtimeOpfsIoHost.owner({ opfsIo: testOpfsWorker })
  cleanup.push(() => opfs.stop(false))
  return { owner: opfs, lease: await opfs.open(4) }
}

/** Each open disk's owner, which retires the disk's I/O Worker. */
const owners = new Map<OpfsExtentDisk, OpfsOwner>()

/** Close `disk` and retire its I/O Worker, whose exit releases the volume's handles. */
async function retire(disk: OpfsExtentDisk): Promise<void> {
  await disk.close()
  await owners.get(disk)?.stop(false)
}

async function openDisk(options: { create?: boolean; readOnly?: boolean } = {}) {
  const { owner: opfs, lease } = await owner()
  const disk = await OpfsExtentDisk.open({
    port: lease.opfsPort,
    dirName,
    incarnation: incarnation++,
    create: options.create ?? !options.readOnly,
    readOnly: options.readOnly ?? false,
    maxHandles: lease.maxHandles,
    handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
  })
  owners.set(disk, opfs)
  cleanup.push(() => {
    owners.delete(disk)
    return disk.close()
  })
  return disk
}

async function mount(options: { create?: boolean; readOnly?: boolean } = {}): Promise<Volume> {
  const disk = await openDisk(options)
  const driver = await DiskfsDriver.open(disk, {
    formatIfEmpty: options.create ?? !options.readOnly,
    autoGc: false,
    ...(options.readOnly ? { readOnly: true } : {}),
  })
  return { disk, driver }
}

/** A mounted volume written, released and retired: a formatted workspace at rest. */
async function formatWithFiles(files: number): Promise<void> {
  const { disk, driver } = await mount({ create: true })
  for (let i = 0; i < files; i++) await commitFile(driver, i)
  await driver.release()
  await retire(disk)
}

async function park({ disk, driver }: Volume): Promise<void> {
  await driver.park((signal) => disk.closeGate(signal), new AbortController().signal)
  await disk.detach(!driver.readOnlyDriver)
}

async function reattach({ disk }: Volume): Promise<ReattachVerdict> {
  const verdict = await disk.reattach()
  if (verdict !== ReattachVerdict.RESUMED) return verdict
  disk.reopenGate()
  return verdict
}

function activeSequence(meta: Uint8Array): bigint {
  const slots = [0, 1].map((slot) =>
    decodeSuperblockSlot(meta.subarray(slot * BLOCK_SIZE, (slot + 1) * BLOCK_SIZE)),
  )
  return slots.reduce(
    (max, slot) => (slot && slot.commitSequence > max ? slot.commitSequence : max),
    -1n,
  )
}

describe("the open-intent token", () => {
  type OpenRequest = Extract<OpfsIoRequest, { readonly kind: typeof OpfsIoKind.OPEN }>

  function openRequest(id: number, options: Partial<OpenRequest> = {}): OpenRequest {
    return {
      id,
      incarnation: 1,
      kind: OpfsIoKind.OPEN,
      dirName,
      create: true,
      readOnly: false,
      maxHandles: MIN_RUNTIME_OPFS_HANDLES,
      handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
      openToken: new Uint8Array(OPEN_INTENT_BYTES).fill(id).buffer,
      ...options,
    }
  }

  async function answer(io: OpfsIoWorkerEngine, request: OpfsIoRequest) {
    return (await io.handle(request)).response
  }

  test("OPEN writes nothing; the first change writes and flushes the token first, once", async () => {
    await formatWithFiles(1)
    const before = readMeta()!
    const io = new OpfsIoWorkerEngine()
    const opened = await answer(io, openRequest(7, { create: false }))
    expect(opened).toMatchObject({ ok: true })
    expect(new Uint8Array((opened as { openToken: ArrayBuffer }).openToken)).toEqual(
      tokenOf(before)!,
    )
    expect(readMeta()).toEqual(before)

    const flushed: string[] = []
    storage.hooks.flush = (name) => flushed.push(name)
    const provision = { id: 2, incarnation: 1, kind: OpfsIoKind.PROVISION, extent: 9 } as const
    expect(await answer(io, provision)).toMatchObject({ ok: true })
    expect(tokenOf(readMeta())).toEqual(new Uint8Array(OPEN_INTENT_BYTES).fill(7))
    expect(flushed[0]).toBe(DISKFS_OPFS_META)
    expect(readMeta()!.subarray(0, OPEN_INTENT_OFFSET)).toEqual(
      before.subarray(0, OPEN_INTENT_OFFSET),
    )

    flushed.length = 0
    expect(await answer(io, { ...provision, id: 3, extent: 10 })).toMatchObject({ ok: true })
    expect(flushed).not.toContain(DISKFS_OPFS_META)
    await answer(io, { id: 4, incarnation: 1, kind: OpfsIoKind.DETACH, stamp: false })
  })

  test("a read-only OPEN and DETACH without stamp leave meta byte-identical", async () => {
    await formatWithFiles(1)
    const before = readMeta()!
    const io = new OpfsIoWorkerEngine()
    expect(await answer(io, openRequest(5, { create: false, readOnly: true }))).toMatchObject({
      ok: true,
    })
    expect(
      await answer(io, { id: 2, incarnation: 1, kind: OpfsIoKind.READ_META, slot: 0 }),
    ).toMatchObject({ ok: true })
    const detached = await answer(io, {
      id: 3,
      incarnation: 1,
      kind: OpfsIoKind.DETACH,
      stamp: false,
    })
    expect(new Uint8Array((detached as { openToken: ArrayBuffer }).openToken)).toEqual(
      tokenOf(before)!,
    )
    expect(readMeta()).toEqual(before)
  })

  test("DETACH flushes touched extents, closes every handle and keeps the port for a later OPEN", async () => {
    await formatWithFiles(0)
    let live = 0
    storage.hooks.onSyncHandleOpened = () => (live += 1)
    storage.hooks.close = () => (live -= 1)
    const io = new OpfsIoWorkerEngine()
    expect(await answer(io, openRequest(3, { create: false }))).toMatchObject({ ok: true })
    const runs = [{ extent: 9, startBlock: 0, bytes: new Uint8Array(BLOCK_SIZE).fill(4).buffer }]
    const provision = { id: 2, incarnation: 1, kind: OpfsIoKind.PROVISION, extent: 9 } as const
    expect(await answer(io, provision)).toMatchObject({ ok: true })
    expect(
      await answer(io, { id: 3, incarnation: 1, kind: OpfsIoKind.WRITE_RUNS, runs }),
    ).toMatchObject({ ok: true })
    expect(live).toBe(2)
    const flushed: string[] = []
    storage.hooks.flush = (name) => flushed.push(name)
    const detached = await answer(io, {
      id: 4,
      incarnation: 1,
      kind: OpfsIoKind.DETACH,
      stamp: true,
    })
    expect(new Uint8Array((detached as { openToken: ArrayBuffer }).openToken)).toEqual(
      new Uint8Array(OPEN_INTENT_BYTES).fill(3),
    )
    expect(flushed.some((name) => name !== DISKFS_OPFS_META)).toBe(true)
    expect(live).toBe(0)
    const again = await answer(io, openRequest(4, { incarnation: 2, create: false }))
    expect(new Uint8Array((again as { openToken: ArrayBuffer }).openToken)).toEqual(
      new Uint8Array(OPEN_INTENT_BYTES).fill(3),
    )
    expect(live).toBe(1)
    await answer(io, { id: 5, incarnation: 2, kind: OpfsIoKind.DETACH, stamp: false })
  })
})

describe("a parked volume resumes only when nobody wrote it", () => {
  test("an unmutated writable mount stamps at DETACH and resumes in place", async () => {
    await formatWithFiles(1)
    const formatted = readMeta()!
    const volume = await mount({ create: false })
    expect(readMeta()).toEqual(formatted)
    await park(volume)
    const parked = readMeta()!
    expect(parked.byteLength).toBe(OPEN_INTENT_OFFSET + OPEN_INTENT_BYTES)
    expect(parked.subarray(0, OPEN_INTENT_OFFSET)).toEqual(
      formatted.subarray(0, OPEN_INTENT_OFFSET),
    )
    expect(tokenOf(parked)).not.toEqual(tokenOf(formatted))
    expect(await reattach(volume)).toBe(ReattachVerdict.RESUMED)
    await commitFile(volume.driver, 1)
    expect(activeSequence(readMeta()!)).toBeGreaterThan(activeSequence(formatted))
    await volume.driver.release()
  })

  test("a foreign mount that only reads leaves resume in place", async () => {
    await formatWithFiles(0)
    const volume = await mount({ create: false })
    await commitFile(volume.driver, 0)
    await park(volume)
    const parked = readMeta()!
    const reader = await mount({ readOnly: true })
    await reader.driver.release()
    await retire(reader.disk)
    expect(readMeta()).toEqual(parked)
    expect(await reattach(volume)).toBe(ReattachVerdict.RESUMED)
    await commitFile(volume.driver, 1)
    await volume.driver.release()
  })

  test("a foreign mount that stamps and aborts before publishing supersedes", async () => {
    await formatWithFiles(1)
    const volume = await mount({ create: false })
    await park(volume)
    const parked = readMeta()!
    const waiting = volume.driver.statfs()
    const foreign = await openDisk({ create: false })
    await foreign.provisionExtent(9)
    await foreign.write({ extent: 9, block: 0 }, new Uint8Array(BLOCK_SIZE).fill(9))
    await retire(foreign)
    expect(readMeta()!.subarray(0, OPEN_INTENT_OFFSET)).toEqual(
      parked.subarray(0, OPEN_INTENT_OFFSET),
    )
    expect(tokenOf(readMeta())).not.toEqual(tokenOf(parked))
    expect(await reattach(volume)).toBe(ReattachVerdict.SUPERSEDED)
    const loss = new VfsOwnerLostError("Superseded")
    volume.disk.failGate(loss)
    volume.driver.relinquish()
    await expect(waiting).rejects.toBe(loss)
    await expect(volume.driver.statfs()).rejects.toBe(loss)
    await volume.driver.release()
    await retire(volume.disk)
    // The volume reopens from its committed root, as after a crash.
    const reopened = await mount({ create: false })
    await commitFile(reopened.driver, 2)
    await reopened.driver.release()
  })

  test("a read-only mount of a token-less volume reboots on reattach", async () => {
    await formatWithFiles(1)
    await writeMeta(readMeta()!.slice(0, OPEN_INTENT_OFFSET))
    const before = readMeta()!
    const volume = await mount({ readOnly: true })
    await park(volume)
    expect(readMeta()).toEqual(before)
    expect(await reattach(volume)).toBe(ReattachVerdict.SUPERSEDED)
    expect(readMeta()).toEqual(before)
  })

  test("a removed volume directory is storage-lost and no meta is created", async () => {
    await formatWithFiles(1)
    const volume = await mount({ create: false })
    await park(volume)
    const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT)
    await disks.removeEntry(dirName, { recursive: true })
    expect(await reattach(volume)).toBe(ReattachVerdict.STORAGE_LOST)
    expect(storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)?.peekDirectory(dirName)).toBeUndefined()
  })

  for (const kind of ["read-only", "forced read-only"] as const) {
    test(`a ${kind} mount parks and reattaches with meta byte-identical`, async () => {
      await formatWithFiles(1)
      if (kind === "forced read-only") {
        const meta = readMeta()!.slice()
        for (const slot of [0, 1]) {
          const at = slot * BLOCK_SIZE
          const envelope = decodeSuperblockSlot(meta.subarray(at, at + BLOCK_SIZE))
          if (!envelope) continue
          const roCompatFeatures = envelope.roCompatFeatures | UNKNOWN_RO_COMPAT_FEATURE
          meta.set(encodeSuperblockSlot({ ...envelope, roCompatFeatures }), at)
        }
        await writeMeta(meta)
      }
      const before = readMeta()!
      const volume = await mount(kind === "read-only" ? { readOnly: true } : { create: false })
      expect(volume.driver.readOnlyDriver).toBe(true)
      const engine = new VfsEngine()
      await engine.mount({ at: "/", driver: volume.driver })
      const directory = await engine.openPath("/", { access: "read", directory: true })
      const status = await statfsOpenFile(engine, directory)
      expect(status.flags).toBe(StatfsFlag.VALID | StatfsFlag.RDONLY)
      expect(status.usage.availableBlocks).toBeGreaterThan(0n)
      await expectErrno(engine.openPath("/new", { access: "write", create: true }), Errno.EROFS)
      await park(volume)
      const waiting = statfsOpenFile(engine, directory)
      expect(await reattach(volume)).toBe(ReattachVerdict.RESUMED)
      expect(await waiting).toEqual(status)
      await directory.close()
      await volume.driver.release()
      await retire(volume.disk)
      expect(readMeta()).toEqual(before)
    })
  }

  test("requests issued while parked wait at the gate and leave with the new incarnation", async () => {
    await formatWithFiles(0)
    const volume = await mount({ create: false })
    await park(volume)
    const parked = readMeta()!
    let settled = false
    const pending = commitFile(volume.driver, 3).finally(() => (settled = true))
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(await reattach(volume)).toBe(ReattachVerdict.RESUMED)
    await pending
    expect(activeSequence(readMeta()!)).toBeGreaterThan(activeSequence(parked))
    await volume.driver.release()
  })

  test("a park the caller aborts before DETACH reopens the gate with nothing lost", async () => {
    await formatWithFiles(0)
    const volume = await mount({ create: false })
    const cancel = new AbortController()
    cancel.abort(new Error("visible again"))
    const outcome = await volume.driver
      .park((signal) => volume.disk.closeGate(signal), cancel.signal)
      .then(
        () => "parked",
        () => "aborted",
      )
    expect(outcome).toBe("aborted")
    volume.disk.reopenGate()
    await commitFile(volume.driver, 4)
    await volume.driver.release()
  })
})

describe("a volume whose first format stopped after its superblock", () => {
  /** An empty directory in the volume's place. */
  async function emptyVolume() {
    const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
    if (disks.peekDirectory(dirName)) disks.evict(dirName)
    return disks.getDirectoryHandle(dirName, { create: true })
  }

  /** What a format writes to a volume of its own. */
  async function format() {
    const volume = await emptyVolume()
    const writes = watchMeta(volume)
    await formatWithFiles(0)
    expect(writes.length).toBeGreaterThanOrEqual(FORMAT_WRITES)
    return { writes, extent: volume.peekFile(opfsExtentFileName(0))!.slice() }
  }

  type Format = Awaited<ReturnType<typeof format>>

  /** Put a volume in place whose format ended after the first `kept` bytes of `token`. */
  async function stopped({ writes, extent }: Format, token: Uint8Array, kept: number) {
    const meta = metaAfter(writes, FormatWrite.TOKEN, 0)
    meta.set(token.subarray(0, kept), OPEN_INTENT_OFFSET)
    const volume = await emptyVolume()
    volume.setFile(DISKFS_OPFS_META, meta)
    volume.setFile(opfsExtentFileName(0), extent.slice())
  }

  // Two random tokens can begin alike, so both volumes keep the same bytes of one.
  test.each([0, 1, 4, 8])(
    "resumes a reader there, but not on another such volume, with %d bytes of its token",
    async (kept) => {
      const first = await format()
      const second = await format()
      const token = first.writes[FormatWrite.TOKEN]!.bytes
      await stopped(first, token, kept)
      const reader = await mount({ readOnly: true })
      await park(reader)
      expect(await reattach(reader)).toBe(ReattachVerdict.RESUMED)

      await park(reader)
      await stopped(second, token, kept)
      expect(await reattach(reader)).toBe(ReattachVerdict.SUPERSEDED)
    },
  )
})
