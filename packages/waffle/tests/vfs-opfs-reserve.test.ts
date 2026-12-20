import { afterEach, beforeEach, expect, test } from "bun:test"
import { RESERVE_BYTES, SpaceReserve } from "../vfs/diskfs/commit/space-reserve.js"
import { OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js"
import { DISKFS_OPFS_RESERVE, DISKFS_OPFS_ROOT } from "../vfs/diskfs/opfs-layout.js"
import { MIN_RUNTIME_OPFS_HANDLES, OpfsMessage } from "../vfs/diskfs/opfs-messages.js"
import { Errno } from "../vfs/errno.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"

const dirName = "reserve"
const step = 64 * 1024
let storage: FakeBrowserStorage
let worker: TestOpfsWorker
let disk: OpfsExtentDisk
let channel: MessageChannel
let trims: MessageChannel

beforeEach(async () => {
  storage = installFakeBrowserStorage()
  worker = new TestOpfsWorker()
  channel = new MessageChannel()
  trims = new MessageChannel()
  worker.postMessage({ type: OpfsMessage.ATTACH, port: channel.port2, trims: trims.port2 })
  disk = await OpfsExtentDisk.open({
    port: channel.port1,
    dirName,
    incarnation: 1,
    maxHandles: MIN_RUNTIME_OPFS_HANDLES,
    handoffMs: 5000,
  })
})

afterEach(async () => {
  try {
    await disk.close()
  } finally {
    worker.terminate()
    channel.port1.close()
    trims.port1.close()
    storage.restore()
  }
})

function observeReserve() {
  const sizes: number[] = []
  let closes = 0
  const attempts = () =>
    storage.openedSyncHandles.filter((path) => path.endsWith("/" + DISKFS_OPFS_RESERVE)).length
  const initial = attempts()
  storage.hooks.close = (name) => {
    if (name === DISKFS_OPFS_RESERVE) closes++
  }
  storage.hooks.truncate = (name, size) => {
    if (name === DISKFS_OPFS_RESERVE) sizes.push(size)
  }
  const dir = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!.peekDirectory(dirName)!
  return {
    sizes,
    count: () => ({ opens: attempts() - initial, closes }),
    length: () => dir.peekFile(DISKFS_OPFS_RESERVE)?.byteLength,
  }
}

test.each([0, step, RESERVE_BYTES, RESERVE_BYTES + BLOCK_SIZE])(
  "one acquisition discovers and fills an initial reserve of %i bytes",
  async (before) => {
    if (before) await disk.holdReserve(before)
    const reserve = SpaceReserve.of(disk)!
    const seen = observeReserve()
    const short = before < RESERVE_BYTES
    expect(await reserve.take()).toBe(short)
    expect(seen.length()).toBe(Math.max(before, RESERVE_BYTES))
    expect(seen.sizes).toEqual(short ? [RESERVE_BYTES] : [])
    expect(await reserve.take()).toBe(false)
    expect(await reserve.blocks()).toBe(Math.max(before, RESERVE_BYTES) / BLOCK_SIZE)
    expect(seen.count()).toEqual({ opens: 1, closes: 1 })
    await reserve.keepOnly(1)
    expect(seen.length()).toBe(BLOCK_SIZE)
    expect(seen.count()).toEqual({ opens: 2, closes: 2 })
  },
)

test.each(["QuotaExceededError", "NS_ERROR_FILE_NO_DEVICE_SPACE", "UnknownError"])(
  "initial extension preserves partial space and closes before fallback on %s",
  async (failure) => {
    await disk.holdReserve(step)
    const reserve = SpaceReserve.of(disk)!
    const seen = observeReserve()
    storage.hooks.truncate = (_, size) => {
      seen.sizes.push(size)
      throw new DOMException("refused", failure)
    }
    expect(await reserve.take()).toBe(false)
    expect(reserve.unavailable).toBe(false)
    expect(await reserve.blocks()).toBe(step / BLOCK_SIZE)
    expect(seen.length()).toBe(step)
    expect(seen.sizes).toEqual([RESERVE_BYTES, 2 * step])
    const expected = failure === "UnknownError" ? 4 : 2
    expect(seen.count()).toEqual({ opens: expected, closes: expected })
  },
)

test("an unreadable reserve stays unavailable until the next take", async () => {
  const reserve = SpaceReserve.of(disk)!
  const seen = observeReserve()
  storage.hooks.read = (name) => {
    if (name === DISKFS_OPFS_RESERVE) throw new Error("measurement failed")
  }
  expect(await reserve.take()).toBe(false)
  expect(await reserve.blocks()).toBeUndefined()
  expect(seen.sizes).toEqual([])
  expect(seen.count()).toEqual({ opens: 1, closes: 1 })
  delete storage.hooks.read
  expect(await reserve.take()).toBe(true)
  expect(seen.count()).toEqual({ opens: 2, closes: 2 })
})

test.each([true, false])(
  "uncertain close faults the disk even with resize refusal %s",
  async (refused) => {
    const reserve = SpaceReserve.of(disk)!
    const seen = observeReserve()
    storage.hooks.close = () => {
      throw new Error("close failed")
    }
    if (refused)
      storage.hooks.truncate = () => {
        throw new DOMException("full", "QuotaExceededError")
      }
    await expect(reserve.take()).rejects.toMatchObject({
      errno: refused ? Errno.ENOSPC : Errno.EIO,
    })
    expect(disk.faulted).toBe(true)
    await expect(disk.holdReserve()).rejects.toMatchObject({ errno: Errno.EIO })
    expect(seen.count().opens).toBe(1)
  },
)

test("the last step can still fill a reserve after the full request failed", async () => {
  await disk.holdReserve(RESERVE_BYTES - step)
  const reserve = SpaceReserve.of(disk)!
  const seen = observeReserve()
  storage.hooks.truncate = (_, size) => {
    seen.sizes.push(size)
    if (seen.sizes.length === 1) throw new DOMException("full", "QuotaExceededError")
  }
  expect(await reserve.take()).toBe(true)
  expect(seen.sizes).toEqual([RESERVE_BYTES, RESERVE_BYTES])
  expect(seen.count()).toEqual({ opens: 2, closes: 2 })
  expect(seen.length()).toBe(RESERVE_BYTES)
})

test("a measurement clears the prior I/O failure even if growth hits quota", async () => {
  await disk.holdReserve(step)
  const reserve = SpaceReserve.of(disk)!
  storage.hooks.read = (name) => {
    if (name === DISKFS_OPFS_RESERVE) throw new Error("unreadable")
  }
  expect(await reserve.take()).toBe(false)
  expect(reserve.unavailable).toBe(true)
  delete storage.hooks.read
  storage.hooks.truncate = () => {
    throw new DOMException("full", "QuotaExceededError")
  }
  expect(await reserve.take()).toBe(false)
  expect(reserve.unavailable).toBe(false)
  expect(await reserve.blocks()).toBe(step / BLOCK_SIZE)
})

test("quota before measurement still tries the full request", async () => {
  const reserve = SpaceReserve.of(disk)!
  const seen = observeReserve()
  storage.hooks.read = (name) => {
    if (name !== DISKFS_OPFS_RESERVE) return
    delete storage.hooks.read
    throw new DOMException("full", "QuotaExceededError")
  }
  expect(await reserve.take()).toBe(true)
  expect(seen.count()).toEqual({ opens: 2, closes: 2 })
  expect(seen.sizes).toEqual([RESERVE_BYTES])
})

test("short growth keeps the original increment and releases the last handle slot", async () => {
  await disk.holdReserve(step)
  const reserve = SpaceReserve.of(disk)!
  const seen = observeReserve()
  const dir = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!.peekDirectory(dirName)!
  let reads = 0
  storage.hooks.read = (name) => {
    if (name !== DISKFS_OPFS_RESERVE || ++reads !== 2) return
    dir.setFile(name, new Uint8Array(step + BLOCK_SIZE))
  }
  storage.hooks.truncate = (_, size) => {
    seen.sizes.push(size)
    if (seen.sizes.length > 1) throw new DOMException("full", "QuotaExceededError")
  }
  expect(await reserve.take()).toBe(false)
  expect(seen.sizes).toEqual([RESERVE_BYTES, 2 * step])
  expect(await reserve.blocks()).toBe(step / BLOCK_SIZE)
  expect(seen.count()).toEqual({ opens: 2, closes: 2 })
  delete storage.hooks.truncate
  await disk.provisionExtent(0)
  expect(await disk.holdReserve()).toBe(step + BLOCK_SIZE)
})

test("storage loss during denied growth outranks the measured length", async () => {
  const reserve = SpaceReserve.of(disk)!
  const seen = observeReserve()
  storage.hooks.truncate = () => {
    storage.opfs.clearFiles()
    throw new DOMException("full", "QuotaExceededError")
  }
  const error = await reserve.take().catch((reason: unknown) => reason)
  expect(disk.loss).toBeDefined()
  expect(error).toBe(disk.loss)
  await expect(reserve.take()).rejects.toBe(error)
  expect(seen.count()).toEqual({ opens: 1, closes: 1 })
})
