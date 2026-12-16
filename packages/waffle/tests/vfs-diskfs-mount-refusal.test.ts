import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { DEFAULT_HANDOFF_TIMEOUT_MS } from "../vfs/diskfs/opfs-messages.js"
import { BLOCK_SIZE, Errno, VfsErrnoError } from "../vfs/index.js"
import {
  CorruptDiskError,
  DiskfsDriver,
  FORMAT_MAJOR_V1,
  LifecycleState,
  OpfsExtentDisk,
  decodeSuperblockSlot,
  encodeSuperblockSlot,
  unpackPbn,
} from "../vfs/diskfs/index.js"
import { crc32 } from "../vfs/diskfs/crc32.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  opfsExtentFileName,
} from "../vfs/diskfs/opfs-layout.js"
import { runtimeOpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js"
import { testOpfsWorker } from "./fixtures/opfs-worker.js"

const enc = new TextEncoder()

async function expectCorrupt(promise: Promise<unknown>, code: CorruptDiskError["code"]) {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(CorruptDiskError)
  expect((error as CorruptDiskError).code).toBe(code)
}

async function commitFile(driver: DiskfsDriver, file: number): Promise<void> {
  const stage = await driver.openFileStage({ mode: 0o644 })
  await driver.appendFileStage(stage, new Uint8Array(BLOCK_SIZE).fill(file + 1))
  await driver.commitFileStage(stage, 1n, enc.encode(`f${file}`))
}

describe("OPFS volumes refuse a mount without modifying on-disk state", () => {
  const dirName = "opfs-mount-refusal"
  let storage: FakeBrowserStorage
  let incarnation = 1

  beforeEach(() => {
    storage = installFakeBrowserStorage()
  })
  afterEach(() => storage.restore())

  async function withOpfsDisk<T>(
    options: { readonly create?: boolean; readonly readOnly?: boolean },
    run: (disk: OpfsExtentDisk) => Promise<T>,
  ): Promise<T> {
    const owner = runtimeOpfsIoHost.owner({ opfsIo: testOpfsWorker })
    const lease = await owner.open(4)
    try {
      const disk = await OpfsExtentDisk.open({
        port: lease.opfsPort,
        dirName,
        incarnation: incarnation++,
        create: options.create ?? true,
        readOnly: options.readOnly ?? false,
        maxHandles: lease.maxHandles,
        handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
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

  async function mount(options: { readonly create?: boolean } = {}): Promise<void> {
    await withOpfsDisk({ create: options.create ?? true }, async (disk) => {
      const driver = await DiskfsDriver.open(disk, {
        formatIfEmpty: options.create ?? true,
        autoGc: false,
      })
      await driver.release()
    })
  }

  async function volumeDir() {
    const disksDir = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
    return disksDir.getDirectoryHandle(dirName, { create: true })
  }

  async function readMetaBytes(): Promise<Uint8Array | undefined> {
    const dir = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)?.peekDirectory(dirName)
    return dir?.peekFile(DISKFS_OPFS_META)
  }

  async function writeMetaBytes(bytes: Uint8Array): Promise<void> {
    const dir = await volumeDir()
    dir.setFile(DISKFS_OPFS_META, bytes)
  }

  async function formatWithFiles(files: number): Promise<Uint8Array> {
    let uuid: Uint8Array = new Uint8Array(0)
    await withOpfsDisk({ create: true }, async (disk) => {
      const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
      uuid = driver.uuid
      for (let i = 0; i < files; i++) await commitFile(driver, i)
      await driver.release()
    })
    return uuid
  }

  function decodeSlots(meta: Uint8Array) {
    const slot0 = meta.subarray(0, BLOCK_SIZE)
    const slot1 = meta.subarray(BLOCK_SIZE, BLOCK_SIZE * 2)
    const env0 = decodeSuperblockSlot(slot0)
    const env1 = decodeSuperblockSlot(slot1)
    const activeSlot: 0 | 1 = (env0?.commitSequence ?? -1n) >= (env1?.commitSequence ?? -1n) ? 0 : 1
    const active = activeSlot === 0 ? env0! : env1!
    return { slot0, slot1, env0, env1, activeSlot, active }
  }

  const damagedMeta: readonly (readonly [string, Uint8Array])[] = [
    ["a 16-byte zero-filled meta file", new Uint8Array(16)],
    ["a 4,095-byte torn meta file", new Uint8Array(4095)],
    ["a 2-slot non-zero garbage meta file", new Uint8Array(BLOCK_SIZE * 2).fill(0xaa)],
  ]

  for (const [label, bytes] of damagedMeta) {
    test(`${label} is refused as CORRUPT_DISK without formatting`, async () => {
      await writeMetaBytes(bytes)
      const before = await readMetaBytes()
      await expectCorrupt(mount({ create: true }), "CORRUPT_DISK")
      expect(await readMetaBytes()).toEqual(before)
    })
  }

  for (const length of [16, 4095]) {
    test(`a torn ${length}-byte meta file keeps its length through two create mounts`, async () => {
      await writeMetaBytes(new Uint8Array(length).fill(0x5a))
      const before = await readMetaBytes()
      await expectCorrupt(mount({ create: true }), "CORRUPT_DISK")
      await expectCorrupt(mount({ create: true }), "CORRUPT_DISK")
      expect((await readMetaBytes())?.byteLength).toBe(length)
      expect(await readMetaBytes()).toEqual(before)
    })
  }

  test("extents present with a missing meta file are refused as CORRUPT_DISK without creating meta", async () => {
    const dir = await volumeDir()
    dir.setFile(opfsExtentFileName(0), new Uint8Array(BLOCK_SIZE))
    await expectCorrupt(mount({ create: true }), "CORRUPT_DISK")
    await expectCorrupt(mount({ create: false }), "CORRUPT_DISK")
    expect(await readMetaBytes()).toBeUndefined()
  })

  test("a volume directory with neither meta nor extents is ENOENT without create", async () => {
    await volumeDir()
    const err = await mount({ create: false }).then(
      () => undefined,
      (reason: unknown) => reason,
    )
    expect(err).toBeInstanceOf(VfsErrnoError)
    expect((err as VfsErrnoError).errno).toBe(Errno.ENOENT)
  })

  test("a damaged fallback slot beside a valid slot keeps the volume and its UUID", async () => {
    const uuid = await formatWithFiles(0)
    const meta = (await readMetaBytes())!
    const { activeSlot } = decodeSlots(meta)
    const damaged = meta.slice()
    const fallbackOffset = (1 - activeSlot) * BLOCK_SIZE
    damaged.fill(0xff, fallbackOffset, fallbackOffset + BLOCK_SIZE)
    await writeMetaBytes(damaged)
    await withOpfsDisk({ create: false }, async (disk) => {
      const driver = await DiskfsDriver.open(disk, { formatIfEmpty: false })
      expect(driver.uuid).toEqual(uuid)
      await driver.release()
    })
  })

  test("a future-format volume is refused as UNSUPPORTED_FORMAT without modifying meta", async () => {
    await formatWithFiles(0)
    const meta = (await readMetaBytes())!
    const { env0, env1 } = decodeSlots(meta)
    const upgraded = meta.slice()
    if (env0) {
      upgraded.set(encodeSuperblockSlot({ ...env0, majorVersion: FORMAT_MAJOR_V1 + 1 }), 0)
    }
    if (env1) {
      upgraded.set(encodeSuperblockSlot({ ...env1, majorVersion: FORMAT_MAJOR_V1 + 1 }), BLOCK_SIZE)
    }
    await writeMetaBytes(upgraded)
    const before = await readMetaBytes()
    await expectCorrupt(mount({ create: true }), "UNSUPPORTED_FORMAT")
    await expectCorrupt(mount({ create: false }), "UNSUPPORTED_FORMAT")
    expect(await readMetaBytes()).toEqual(before)
  })

  test("a deleting volume is refused as DELETED_WORKSPACE, and a newer major over deleting is UNSUPPORTED_FORMAT", async () => {
    await formatWithFiles(0)
    const meta = (await readMetaBytes())!
    const { activeSlot, active } = decodeSlots(meta)
    const deleting = encodeSuperblockSlot({
      ...active,
      commitSequence: active.commitSequence + 1n,
      lifecycle: LifecycleState.DELETING,
      rootRef: { pbn: 0n, incarnation: 0n, crc: 0 },
    })
    const updated = new Uint8Array(Math.max(BLOCK_SIZE * 2, meta.byteLength))
    updated.set(meta)
    updated.set(deleting, (1 - activeSlot) * BLOCK_SIZE)
    await writeMetaBytes(updated)
    await expectCorrupt(mount({ create: false }), "DELETED_WORKSPACE")

    const futureDeleting = encodeSuperblockSlot({
      ...active,
      majorVersion: FORMAT_MAJOR_V1 + 1,
      commitSequence: active.commitSequence + 2n,
      lifecycle: LifecycleState.DELETING,
      rootRef: { pbn: 0n, incarnation: 0n, crc: 0 },
    })
    const futureMeta = updated.slice()
    futureMeta.set(futureDeleting, activeSlot * BLOCK_SIZE)
    await writeMetaBytes(futureMeta)
    const before = await readMetaBytes()
    await expectCorrupt(mount({ create: false }), "UNSUPPORTED_FORMAT")
    expect(await readMetaBytes()).toEqual(before)
  })

  test("a root record of an unsupported version under a v1 superblock is CORRUPT_DISK", async () => {
    await formatWithFiles(0)
    const meta = (await readMetaBytes())!
    const { activeSlot, active } = decodeSlots(meta)
    const { extent, block } = unpackPbn(active.rootRef.pbn)
    const dir = await volumeDir()
    const extentFile = opfsExtentFileName(extent)
    const extentBytes = dir.peekFile(extentFile)!
    const rootOffset = block * BLOCK_SIZE
    const root = extentBytes.slice(rootOffset, rootOffset + BLOCK_SIZE)
    const view = new DataView(root.buffer)
    view.setUint32(4, 2, true)
    const crc = crc32(root, 0, BLOCK_SIZE - 4)
    view.setUint32(BLOCK_SIZE - 4, crc, true)
    extentBytes.set(root, rootOffset)
    dir.setFile(extentFile, extentBytes)

    const resealed = encodeSuperblockSlot({ ...active, rootRef: { ...active.rootRef, crc } })
    const updated = meta.slice()
    updated.set(resealed, activeSlot * BLOCK_SIZE)
    await writeMetaBytes(updated)
    const before = await readMetaBytes()
    await expectCorrupt(mount({ create: false }), "CORRUPT_DISK")
    expect(await readMetaBytes()).toEqual(before)
  })

  test("an empty volume formats and preserves its UUID across reopen", async () => {
    const uuid = await formatWithFiles(1)
    await withOpfsDisk({ create: false }, async (disk) => {
      const driver = await DiskfsDriver.open(disk, { formatIfEmpty: false })
      expect(driver.uuid).toEqual(uuid)
      await driver.release()
    })
  })
})
