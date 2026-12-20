import { expect, test } from "bun:test"
import { BLOCK_SIZE, Errno, VfsEngine } from "../vfs/index.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import type { ExtentWriteBatchItem } from "../vfs/diskfs/disk.js"
import type { BlockAddress } from "../vfs/diskfs/format.js"
import { FrameDelivery, type VfsOpenFile } from "../vfs/ofd.js"
import { expectErrno } from "./support/driver-conformance.js"

const text = new TextDecoder()
const bytes = new TextEncoder()

class SpillDisk extends FaultingMemoryDisk {
  readonly entered = Promise.withResolvers<void>()
  readonly resume = Promise.withResolvers<void>()
  hold = false
  holdRead = false

  override async read(address: BlockAddress, into: Uint8Array) {
    if (this.holdRead) {
      this.entered.resolve()
      await this.resume.promise
    }
    return super.read(address, into)
  }

  override async writeBatch(batch: readonly ExtentWriteBatchItem[]) {
    if (this.hold) {
      this.entered.resolve()
      await this.resume.promise
    }
    await super.writeBatch(batch)
  }
}

async function setup() {
  const disk = new SpillDisk()
  const driver = await DiskfsDriver.open(disk, {
    formatIfEmpty: true,
    autoGc: false,
    dataCacheLimit: 0,
  })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const file = await engine.openPath("/input", { access: "readwrite", create: true })
  await file.write(bytes.encode("abcdefgh"), { offset: 0n })
  await file.sync()
  async function close() {
    await file.close()
    await driver.release()
  }
  return { file, disk, driver, close }
}

function read(file: VfsOpenFile, offset?: bigint) {
  const frames: string[] = []
  return file
    .readFramed(
      4,
      BLOCK_SIZE,
      async (chunk, last) => {
        expect(last).toBe(true)
        frames.push(text.decode(chunk))
        return FrameDelivery.ACCEPTED
      },
      { offset },
    )
    .then((count) => ({ frames, count }))
}

// A staged inode with unsaved metadata can require an in-place rewrite. Its read
// hold applies even to unrelated files. A saved stage permits independent reads.
test.each([false, true])(
  "one-frame reads respect the read epoch during a spill, saved stage %s",
  async (saved) => {
    const { file, disk, driver, close } = await setup()
    const stage = await driver.openFileStage()
    if (saved) await driver.sync(0n)
    disk.hold = true
    const spill = driver.appendFileStage(stage, new Uint8Array(80 * BLOCK_SIZE))
    const results: string[] = []
    try {
      await disk.entered.promise
      const direct = new Uint8Array(4)
      const normal = file
        .read(direct, { offset: 2n })
        .then((count) => results.push(text.decode(direct.subarray(0, count))))
      const sequential = read(file).then((result) => results.push(...result.frames))
      const positioned = read(file, 4n).then((result) => results.push(...result.frames))
      // Drain runnable continuations on the memory disk while the spill stays blocked.
      await new Promise((resolve) => setTimeout(resolve, 0))
      const beforeRelease = results.toSorted()
      disk.resume.resolve()
      await Promise.all([normal, sequential, positioned, spill])
      expect(beforeRelease).toEqual(saved ? ["abcd", "cdef", "efgh"] : [])
      expect(results.toSorted()).toEqual(["abcd", "cdef", "efgh"])
      expect(await file.seek(0n, "current")).toBe(4n)
    } finally {
      disk.resume.resolve()
      await spill.catch(() => undefined)
      await driver.abortFileStage(stage)
      await close()
    }
  },
)

test("a read callback can overwrite the file without changing the remaining frames", async () => {
  const { file, close } = await setup()
  try {
    const frames: string[] = []
    const count = await file.readFramed(8, 4, async (chunk) => {
      frames.push(text.decode(chunk))
      if (frames.length === 1) await file.write(bytes.encode("12345678"), { offset: 0n })
      return FrameDelivery.ACCEPTED
    })
    expect(count).toBe(8)
    expect(frames).toEqual(["abcd", "efgh"])
    expect(await read(file, 4n)).toEqual({ frames: ["5678"], count: 4 })
    expect(await read(file)).toEqual({ frames: [], count: 0 })
  } finally {
    await close()
  }
})

test("a short single frame across a block boundary advances only on acceptance", async () => {
  const { file, close } = await setup()
  try {
    const at = BigInt(BLOCK_SIZE - 1)
    await file.write(bytes.encode("xy"), { offset: at })
    await file.seek(at, "start")
    const reject = async () => FrameDelivery.REJECTED
    const stop = new AbortController()
    stop.abort()
    await expectErrno(file.readFramed(4, 4, reject, { signal: stop.signal }), Errno.EINTR)
    await expectErrno(read(file, -1n), Errno.EINVAL)
    expect(await file.readFramed(4, 4, reject)).toBe(0)
    expect(await file.seek(0n, "current")).toBe(at)
    expect(await read(file)).toEqual({ frames: ["xy"], count: 2 })
    expect(await file.seek(0n, "current")).toBe(at + 2n)
  } finally {
    await close()
  }
})

test("interrupting a single disk range before delivery keeps the cursor and data", async () => {
  const { file, disk, close } = await setup()
  const stop = new AbortController()
  const chunk = new Uint8Array(BLOCK_SIZE).fill(42)
  try {
    await file.write(chunk, { offset: 0n })
    await file.sync()
    disk.holdRead = true
    const read = file.readFramed(
      BLOCK_SIZE,
      BLOCK_SIZE,
      async () => {
        throw new Error("interrupted bytes reached the caller")
      },
      { signal: stop.signal },
    )
    await disk.entered.promise
    stop.abort()
    disk.resume.resolve()
    await expectErrno(read, Errno.EINTR)
    expect(await file.seek(0n, "current")).toBe(0n)
    const actual = new Uint8Array(BLOCK_SIZE)
    expect(await file.read(actual)).toBe(BLOCK_SIZE)
    expect(actual).toEqual(chunk)
  } finally {
    disk.resume.resolve()
    await close()
  }
})

test("closing a descriptor during delivery leaves the delivered bytes intact", async () => {
  const { file, close } = await setup()
  try {
    const count = await file.readFramed(8, BLOCK_SIZE, async (chunk) => {
      await file.close()
      expect(text.decode(chunk)).toBe("abcdefgh")
      return FrameDelivery.COMPLETED
    })
    expect(count).toBe(8)
  } finally {
    await close()
  }
})
