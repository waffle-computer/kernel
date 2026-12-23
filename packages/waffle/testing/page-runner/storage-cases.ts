/** What the runner's own controls run in a browser: a few plain uses of its storage. */
import {
  encodeOpfsDirectory,
  OPFS_TEST_PREFIX,
  removeOpfsDirectoryEntry,
  type StorageAllocationHooks,
} from "../storage-allocation.js"
import type { ListedTests } from "./storage-worker.js"

/** One browser storage case. `run()` owns the directory it allocates. */
export interface BrowserStorageTest {
  readonly label: string
  /** The case needs a browser profile on disk, not an off-the-record one. */
  readonly profileOnDisk?: boolean
  run(): Promise<void>
}

const FILE = "file"
const TEXT = "saved"

interface StorageCase {
  readonly label: string
  readonly profileOnDisk?: boolean
  run(directory: FileSystemDirectoryHandle): Promise<void>
}

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

/** `createWritable` is missing in older WebKit, and every engine has this in a Worker. */
interface SyncFile {
  read(bytes: Uint8Array, at: { at: number }): number
  write(bytes: Uint8Array, at: { at: number }): number
  flush(): void
  close(): void
}

async function withFile<T>(
  directory: FileSystemDirectoryHandle,
  use: (file: SyncFile) => T,
): Promise<T> {
  const entry = await directory.getFileHandle(FILE, { create: true })
  const file = await (
    entry as FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncFile> }
  ).createSyncAccessHandle()
  try {
    return use(file)
  } finally {
    file.close()
  }
}

function save(file: SyncFile): void {
  file.write(new TextEncoder().encode(TEXT), { at: 0 })
  file.flush()
}

const cases: readonly StorageCase[] = [
  {
    label: "a saved file is read back",
    profileOnDisk: true,
    async run(directory) {
      await withFile(directory, save)
      const bytes = new Uint8Array(TEXT.length)
      await withFile(directory, (file) => file.read(bytes, { at: 0 }))
      check(new TextDecoder().decode(bytes) === TEXT, "The file has lost what was saved in it")
    },
  },
  {
    label: "a new directory is empty",
    async run(directory) {
      const names = await Array.fromAsync(directory.keys())
      check(names.length === 0, `A new directory already has ${names.join(", ")}`)
    },
  },
  {
    label: "a removed file is gone",
    async run(directory) {
      await withFile(directory, save)
      await directory.removeEntry(FILE)
      const names = await Array.fromAsync(directory.keys())
      check(names.length === 0, `The directory still has ${names.join(", ")}`)
    },
  },
]

/** The storage Worker's answer to a list request: every case's label, and which need a disk profile. */
export function listStorageTests(opfs: readonly BrowserStorageTest[]): ListedTests {
  return {
    tests: { opfs: opfs.map((test) => test.label) },
    profileOnDisk: opfs.filter((test) => test.profileOnDisk).map((test) => test.label),
  }
}

export function opfsStorageTests(allocation?: StorageAllocationHooks): BrowserStorageTest[] {
  return cases.map(({ label, profileOnDisk = false, run }) => ({
    label: `OPFS ${label}`,
    profileOnDisk,
    async run() {
      const name = encodeOpfsDirectory(
        allocation?.name() ?? `${OPFS_TEST_PREFIX}${crypto.randomUUID()}`,
      )
      await allocation?.allocate({ kind: "opfs-directory", name })
      const root = await navigator.storage.getDirectory()
      try {
        await run(await root.getDirectoryHandle(name, { create: true }))
      } finally {
        await removeOpfsDirectoryEntry(name)
      }
    },
  }))
}
