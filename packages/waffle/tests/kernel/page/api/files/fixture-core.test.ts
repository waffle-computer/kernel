/** What the exported filesystem owns while other fixtures can be alive in the same process. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { DiskCore } from "../../../../../kernel/core/disk/disk.ts"
import { ListsInRust } from "../../../../../kernel/core/lists-in-rust.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { MAX_FDS } from "../../../../../kernel/tables/layout.ts"
import { SharedDisk } from "../../../../../store/disk/disk.ts"
import { PAGE_BYTES } from "../../../../../memory/wasm-pages.ts"
import { defaultSharedMemoryPlatform } from "../../../../../memory/platform.ts"
import { pageSharedMemoryLedger } from "../../../../../memory/reservations.ts"
import { createTestFilesystem, type TestFilesystem } from "../../../../../testing/filesystem.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { VfsErrorCode } from "../../../../../vfs/runtime-error.ts"
import { chooseForFile } from "../../../scene.ts"
import { bytesOf, visible } from "../rooted/product.ts"
import { errnoOf } from "./file-runtime.ts"

await chooseForFile(afterAll)

const reserved = (): number =>
  pageSharedMemoryLedger(defaultSharedMemoryPlatform).snapshot().reservedBytes
const MIB = 1024 * 1024

test("concurrent fixtures own separate tables and return their reservations independently", async () => {
  const before = reserved()
  const [left, right] = await Promise.all([
    createTestFilesystem({ maxBytes: MIB }),
    createTestFilesystem({ maxBytes: MIB }),
  ])
  try {
    const both = reserved()
    expect(both).toBeGreaterThan(before)
    const root = await right.root("/")
    await (await left.root("/")).mkdir("private")
    expect(await errnoOf(root.stat("private"))).toBe(Errno.ENOENT)
    await left.dispose()
    expect(reserved() - before).toBe((both - before) / 2)
    await root.mkdir("private")
  } finally {
    await Promise.all([left.dispose(), right.dispose()])
  }
  expect(reserved()).toBe(before)
})

/** How many shared bytes `work` makes. A memory counts with all that it may become. */
async function sharedBytesOf(work: () => Promise<unknown>): Promise<number> {
  const { SharedArrayBuffer: Buffer } = globalThis
  const { Memory } = WebAssembly
  let made = 0
  globalThis.SharedArrayBuffer = new Proxy(Buffer, {
    construct(target, [length, ...more]: [number, ...unknown[]]) {
      made += length
      return Reflect.construct(target, [length, ...more])
    },
  })
  WebAssembly.Memory = new Proxy(Memory, {
    construct(target, [descriptor]: [WebAssembly.MemoryDescriptor]) {
      if (descriptor.shared) made += (descriptor.maximum ?? 0) * PAGE_BYTES
      return new target(descriptor)
    },
  })
  try {
    await work()
    return made
  } finally {
    globalThis.SharedArrayBuffer = Buffer
    WebAssembly.Memory = Memory
  }
}
test.each(["memory", "disk"] as const)(
  "the ledger has every shared byte of a fixture with files in %s",
  async (storage) => {
    const before = reserved()
    let fs: TestFilesystem | undefined
    try {
      const made = await sharedBytesOf(async () => {
        fs = await createTestFilesystem({ storage })
      })
      expect(made).toBeGreaterThan(0)
      expect(reserved() - before).toBe(made)
    } finally {
      await fs?.dispose()
    }
    expect(reserved()).toBe(before)
  },
)

test("open files share the descriptor limit of the process that holds their locks", async () => {
  const fs = await createTestFilesystem()
  try {
    const root = await fs.root("/")
    const open = () => root.open("same", { access: "readwrite", create: true })
    const first = await open()
    for (let used = 1; used < MAX_FDS; used++) await open()
    expect(await errnoOf(open())).toBe(Errno.EMFILE)
    await first.close()
    await (await open()).close()
  } finally {
    await fs.dispose()
  }
}, 30_000)

const REMEMBERED = 256
test("a disk distinguishes an expired operation from a new one", async () => {
  const fs = await createTestFilesystem({ storage: "disk" })
  try {
    const root = await fs.root("/")
    const { volume } = root
    expect(await fs.reconcile(volume, "old")).toEqual({ status: "not-committed" })
    await root.replaceFile("file", bytesOf("old"), visible("old"))
    for (let n = 0; n < REMEMBERED; n++)
      await root.replaceFile("file", bytesOf(String(n)), visible(String(n)))
    await fs.sync()
    expect(await fs.reconcile(volume, "old")).toEqual({ status: "unknown", reason: "expired" })
    expect((await fs.reconcile(volume, "0")).status).toBe("committed")
  } finally {
    await fs.dispose()
  }
}, 30_000)

test("only a filesystem with a disk saves, through an instance of its own", async () => {
  const takes = spyOn(DiskCore.prototype, "takePart")
  try {
    for (const storage of ["memory", "disk"] as const) {
      const fs = await createTestFilesystem({ storage })
      try {
        takes.mockClear()
        await (await fs.root("/")).replaceFile("kept", bytesOf("abc"), visible("kept"))
        await fs.sync()
        expect(takes.mock.calls.length > 0).toBe(storage === "disk")
      } finally {
        await fs.dispose()
      }
    }
  } finally {
    takes.mockRestore()
  }
})

test("refusing the owner of the root ends the disk and releases its tables", async () => {
  const before = reserved()
  const make = spyOn(ListsInRust.prototype, "make").mockResolvedValueOnce({
    path: "/",
    errno: -StoreErrno.NOSPC,
  })
  try {
    expect(await errnoOf(createTestFilesystem({ storage: "disk" }))).toBe(Errno.ENOSPC)
    expect(reserved()).toBe(before)
  } finally {
    make.mockRestore()
  }
})

test("a failed disk wakes the caller waiting for a commit", async () => {
  const fs = await createTestFilesystem({ storage: "disk" })
  const commit = spyOn(SharedDisk.prototype, "commit").mockImplementationOnce(() => {
    throw new Error("disk failed")
  })
  try {
    // `rejects` would block this thread, and then the test's own time limit too.
    const error = await fs.sync().catch((reason: unknown) => reason)
    expect(error).toMatchObject({ code: VfsErrorCode.OwnerLost })
  } finally {
    commit.mockRestore()
    await fs.dispose()
  }
})
