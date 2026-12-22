import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createRuntime, type Runtime } from "../index.js"
import { DISKFS_OPFS_ROOT, opfsExtentFileName } from "../vfs/diskfs/opfs-layout.js"
import { Errno } from "../vfs/errno.js"
import { createOpfsWorkspacesApi } from "../vfs/public/browser-workspaces.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import type { FakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

/**
 * A read that the device fails says nothing about the volume, which has to stay as it is. Firefox
 * throws nothing then: it answers a count that no read can have and leaves the buffer as it was.
 */

setDefaultTimeout(SUBPROCESS_TEST_MS)

const NAME = "failed-reads-ws"
const RECORD_EXTENT = opfsExtentFileName(0)
const DATA_EXTENT = opfsExtentFileName(1)
/** One block each, stored one after the other, so a read of the first also fetches those after it. */
const SMALL_FILES = Array.from({ length: 60 }, (_, file) => `/small-${file}`)
const SMALL_BYTES = 3_000
/** Enough blocks to be read in a batch. */
const LARGE_FILE = "/large"
const LARGE_BYTES = 3 * BLOCK_SIZE
const ALL_FILES = SMALL_FILES.concat(LARGE_FILE)

/** A start reads more often: the superblocks, the root record and some pages of the trees. */
const FEWEST_READS = 5

const EIO = { errno: Errno.EIO }
const CORRUPT = { code: "CORRUPT_DISK" }

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)
const opfsIo = () => new TestOpfsWorker().asWorker()

const contentOf = (path: string): Uint8Array =>
  new Uint8Array(path === LARGE_FILE ? LARGE_BYTES : SMALL_BYTES).fill(1 + ALL_FILES.indexOf(path))

function namedRootRuntime(): Runtime {
  const Kernel = kernelWorkerClass()
  const runtime = createRuntime({
    filesystem: { storage: "opfs", name: NAME },
    workspaceOwnership: { onBusy: "error" },
    workers: { fs: () => new Kernel() as unknown as Worker, opfsIo },
  })
  cleanup.push(() => runtime.dispose())
  return runtime
}

async function booted(): Promise<Runtime> {
  const runtime = namedRootRuntime()
  await runtime.filesystem.ready()
  return runtime
}

const eraseCorrupt = (): Promise<void> =>
  createOpfsWorkspacesApi({ opfsSource: { opfsIo } }).eraseCorrupt(NAME)

function volumeOf(storage: FakeBrowserStorage) {
  const volume = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)?.peekDirectory(NAME)
  if (!volume) throw new Error("The volume is gone")
  return volume
}

/** Storage with a closed, healthy volume that holds every file above. */
async function healthyVolume(): Promise<FakeBrowserStorage> {
  const storage = withBrowserStorage()
  const runtime = await booted()
  for (const path of ALL_FILES) {
    await runtime.filesystem.writeFile(path, contentOf(path))
  }
  await runtime.dispose()
  return storage
}

async function expectEveryFile(): Promise<void> {
  const runtime = await booted()
  for (const path of ALL_FILES) {
    expect(await runtime.filesystem.readFile(path)).toEqual(contentOf(path))
  }
  await runtime.dispose()
}

/** How a failed read ends in each browser. `getSize()` answers as before in all of them. */
const FAILURES = {
  "Firefox, which answers a wrong count,": () => true,
  "Chromium and WebKit, which throw,": () => {
    throw new DOMException("The device failed", "InvalidStateError")
  },
} as const
const browsers = Object.entries(FAILURES)
type FailedRead = (typeof browsers)[number][1]

/** Fail only read number `chosen` of those that begin from now on. Answers whether it came. */
function failRead(storage: FakeBrowserStorage, fail: FailedRead, chosen: number): () => boolean {
  let begun = 0
  storage.hooks.failsRead = () => begun++ === chosen && fail()
  return () => {
    storage.hooks.failsRead = undefined
    return begun > chosen
  }
}

test.each(browsers)(
  "in %s any failed read of a start is EIO, and nothing is lost",
  async (_, fail) => {
    const storage = await healthyVolume()
    let failed = 0
    for (; ; failed++) {
      const runtime = namedRootRuntime()
      const ended = failRead(storage, fail, failed)
      const answer = await runtime.filesystem.ready().then(
        () => undefined,
        (error: unknown) => error,
      )
      const cameToIt = ended()
      await runtime.dispose()
      if (!cameToIt) break
      expect(answer).toMatchObject(EIO)
    }
    expect(failed).toBeGreaterThan(FEWEST_READS)
    await expectEveryFile()
  },
)

test.each(browsers)("in %s eraseCorrupt keeps a volume when any read fails", async (_, fail) => {
  const storage = await healthyVolume()
  let failed = 0
  for (; ; failed++) {
    const ended = failRead(storage, fail, failed)
    const answer = await rejection(eraseCorrupt())
    if (!ended()) {
      expect(answer).toMatchObject({ errno: Errno.EINVAL })
      break
    }
    expect(answer).toMatchObject(EIO)
  }
  expect(failed).toBeGreaterThan(FEWEST_READS)
  await expectEveryFile()
})

const reads = browsers.flatMap(([browser, fail]) => [
  [browser, "one block, which fetches those after it,", SMALL_FILES[0]!, fail] as const,
  [browser, "several blocks", LARGE_FILE, fail] as const,
])

test.each(reads)(
  "in %s a failed read of %s leaves nothing behind",
  async (_, _blocks, path, fail) => {
    const storage = await healthyVolume()
    const { filesystem } = await booted()
    storage.hooks.failsRead = fail
    expect(await rejection(filesystem.readFile(path))).toMatchObject(EIO)
    storage.hooks.failsRead = undefined
    for (const file of ALL_FILES) expect(await filesystem.readFile(file)).toEqual(contentOf(file))
  },
)

test.each([
  ["copies the first block and answers its length", BLOCK_SIZE],
  ["answers a wrong count, as in Firefox,", true],
])("a read that %s because of a block after it still gives the file", async (_, answer) => {
  const storage = await healthyVolume()
  const { filesystem } = await booted()
  let failed = 0
  storage.hooks.failsRead = (_name, length) => {
    if (length === BLOCK_SIZE) return false
    failed++
    return answer
  }
  const [first, ...others] = SMALL_FILES
  expect(await filesystem.readFile(first!)).toEqual(contentOf(first!))
  expect(await filesystem.readFile(first!)).toEqual(contentOf(first!))
  expect(failed).toBe(1)
  for (const file of others) expect(await filesystem.readFile(file)).toEqual(contentOf(file))
  expect(failed).toBeGreaterThan(1)
})

test.each([
  ["before a block", 0],
  ["inside a block", 100],
])("an extent file that ends %s is still CORRUPT_DISK", async (_, bytes) => {
  const storage = await healthyVolume()
  const volume = volumeOf(storage)
  volume.setFile(DATA_EXTENT, volume.peekFile(DATA_EXTENT)!.slice(0, bytes))
  const { filesystem } = await booted()
  expect(await rejection(filesystem.readFile(SMALL_FILES[0]!))).toMatchObject(CORRUPT)
  expect(await rejection(filesystem.readFile(LARGE_FILE))).toMatchObject(CORRUPT)
})

test("a volume whose records are cut off is still CORRUPT_DISK, and eraseCorrupt erases it", async () => {
  const storage = await healthyVolume()
  const volume = volumeOf(storage)
  volume.setFile(RECORD_EXTENT, volume.peekFile(RECORD_EXTENT)!.slice(0, 100))
  expect(await rejection(namedRootRuntime().filesystem.ready())).toMatchObject(CORRUPT)
  await eraseCorrupt()
  expect(storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)?.hasDirectory(NAME)).toBe(false)
})
