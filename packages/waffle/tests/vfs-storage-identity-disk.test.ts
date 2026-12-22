import { afterEach, beforeEach, expect, test } from "bun:test"
import { BLOCK_SIZE } from "../vfs/index.js"
import { DiskfsDriver, OpfsExtentDisk } from "../vfs/diskfs/index.js"
import { OPEN_INTENT_BYTES, OPEN_INTENT_OFFSET } from "../vfs/diskfs/format.js"
import { ReattachVerdict } from "../vfs/diskfs/opfs-disk.js"
import { MetaImage } from "../vfs/diskfs/opfs-identity.js"
import { runtimeOpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import { DISKFS_OPFS_META, DISKFS_OPFS_ROOT } from "../vfs/diskfs/opfs-layout.js"
import { DEFAULT_HANDOFF_TIMEOUT_MS } from "../vfs/diskfs/opfs-messages.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js"
import { FormatWrite, metaAfter, watchMeta } from "./fixtures/first-format.js"
import { testOpfsWorker } from "./fixtures/opfs-worker.js"

const enc = new TextEncoder()
const dirName = "identity-disk"
/** Another owner's `meta`, at the size of this volume's. */
const FOREIGN_META = new Uint8Array(OPEN_INTENT_OFFSET + OPEN_INTENT_BYTES).fill(0x5a)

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

interface Volume {
  readonly disk: OpfsExtentDisk
  readonly driver: DiskfsDriver
}

/** A disk opened the way `workspaces.open()` opens one: no owner hears of a loss but its caller. */
async function mount(): Promise<Volume> {
  const disk = await openDisk()
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
  return { disk, driver }
}

async function openDisk(): Promise<OpfsExtentDisk> {
  const owner = runtimeOpfsIoHost.owner({ opfsIo: testOpfsWorker })
  cleanup.push(() => owner.stop(false))
  const lease = await owner.open(4)
  const disk = await OpfsExtentDisk.open({
    port: lease.opfsPort,
    dirName,
    incarnation: incarnation++,
    create: true,
    readOnly: false,
    maxHandles: lease.maxHandles,
    handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
  })
  cleanup.push(() => disk.close())
  return disk
}

async function commitFile(driver: DiskfsDriver, file: number): Promise<void> {
  const stage = await driver.openFileStage({ mode: 0o644 })
  await driver.appendFileStage(stage, new Uint8Array(BLOCK_SIZE).fill(file + 1))
  await driver.commitFileStage(stage, 1n, enc.encode(`f${file}`))
}

/** Remove the volume directory and create it again around another owner's `meta`. */
async function replaceVolume(meta = FOREIGN_META): Promise<void> {
  const disks = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)
  if (!disks) throw new Error("No volume was created")
  disks.evict(dirName)
  const replaced = await disks.getDirectoryHandle(dirName, { create: true })
  replaced.setFile(DISKFS_OPFS_META, meta)
}

function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => new Error("Expected a rejection"),
    (error: unknown) => error,
  )
}

test("once storage is lost, every later disk and driver call fails with the loss", async () => {
  const { disk, driver } = await mount()
  await commitFile(driver, 0)
  await replaceVolume()

  expect(await rejection(commitFile(driver, 1))).toBeInstanceOf(VfsOwnerLostError)
  expect(await rejection(commitFile(driver, 2))).toBeInstanceOf(VfsOwnerLostError)
  expect(await rejection(disk.provisionExtent(9))).toBeInstanceOf(VfsOwnerLostError)
  expect(await rejection(disk.detach(true))).toBeInstanceOf(VfsOwnerLostError)
})

test("a volume that is being formatted is not mistaken for another one at the same point", async () => {
  const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
  const writes = watchMeta(await disks.getDirectoryHandle(dirName, { create: true }))
  const other = await mount()
  await other.driver.release()
  await other.disk.close()
  const started = new Uint8Array(metaAfter(writes, FormatWrite.SUPERBLOCK, 0))
  disks.evict(dirName)

  const disk = await openDisk()
  await disk.provisionExtent(0)
  await replaceVolume(started)
  expect(await rejection(disk.provisionExtent(1))).toBeInstanceOf(VfsOwnerLostError)
})

test("a volume reattached after a park checks the meta it opened again", async () => {
  const { disk, driver } = await mount()
  await commitFile(driver, 0)
  await driver.park((signal) => disk.closeGate(signal), new AbortController().signal)
  await disk.detach(true)
  expect(await disk.reattach()).toBe(ReattachVerdict.RESUMED)
  disk.reopenGate()
  await commitFile(driver, 1)
  await replaceVolume()

  expect(await rejection(commitFile(driver, 2))).toBeInstanceOf(VfsOwnerLostError)
  expect(
    storage.opfs
      .peekDirectory(DISKFS_OPFS_ROOT)
      ?.peekDirectory(dirName)
      ?.peekFile(DISKFS_OPFS_META),
  ).toEqual(FOREIGN_META)
})

test("a volume whose storage is lost refuses to park with the loss", async () => {
  const { disk, driver } = await mount()
  await commitFile(driver, 0)
  await replaceVolume()
  expect(await rejection(commitFile(driver, 1))).toBeInstanceOf(VfsOwnerLostError)

  const parked = driver.park((signal) => disk.closeGate(signal), new AbortController().signal)
  expect(await rejection(parked.then(() => disk.detach(true)))).toBeInstanceOf(VfsOwnerLostError)
})

test("a write that stores nothing past the end of meta leaves the image unchanged", async () => {
  const meta = new Uint8Array(OPEN_INTENT_OFFSET).fill(7)
  const image = MetaImage.read({
    getSize: () => meta.byteLength,
    read: (into, { at }) => {
      into.set(meta.subarray(at, at + into.byteLength))
      return into.byteLength
    },
  })
  const token = new Uint8Array(OPEN_INTENT_BYTES).fill(1)
  image.wrote(token, OPEN_INTENT_OFFSET + BLOCK_SIZE, 0)

  expect(await image.movedFrom({ getFile: async () => new File([meta], DISKFS_OPFS_META) })).toBe(
    false,
  )
})
