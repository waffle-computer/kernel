import { expect, test } from "bun:test"
import {
  type Directory,
  type DiskFile,
  HandleLost,
  type SiteStorage,
  SiteCleared,
  VolumeFile,
  isVolumeThere,
} from "../../../store/disk/disk-file.ts"
import { MemoryFile } from "../memory-file.ts"

/** A site's storage of which every call is noted. The browser's process behind it can restart, and the site can be cleared. */
class FakeStorage implements SiteStorage {
  files = new Map<string, MemoryFile>()
  readonly calls: string[] = []
  /** Handles of an earlier run have ended. */
  run = 0
  site = 0
  /** Lookups that fail before one works again. */
  failing = 0
  /** Handles that are open. While Firefox clears the site's data it answers nothing until there is none. */
  opened = 0
  isClearing = false
  /** Comparisons that say `false` although nothing was cleared. */
  wrong = 0
  estimated: StorageEstimate | Error = {}

  async estimate(): Promise<StorageEstimate> {
    if (this.estimated instanceof Error) throw this.estimated
    return this.estimated
  }
  /** Until then nobody gets the site's root. */
  answersAfter: Promise<void> | undefined
  async getDirectory(): Promise<Directory> {
    await this.answersAfter
    if (this.isClearing && this.opened > 0)
      throw new DOMException("Abort error when calling GetDirectory", "AbortError")
    if (this.isClearing) {
      this.isClearing = false
      this.files.clear()
    }
    if (this.failing > 0) {
      this.failing--
      throw new DOMException("the process is gone", "UnknownError")
    }
    return new FakeDirectory(this, this.site)
  }
  handle(name: string): DiskFile {
    const { run } = this
    const file = this.files.get(name)!
    this.opened++
    let isOpen = true
    const alive = (): MemoryFile => {
      if (this.run !== run || !isOpen)
        throw new DOMException("the handle has ended", "InvalidStateError")
      return file
    }
    return {
      read: (into, options) => alive().read(into, options),
      write: (from, options) => alive().write(from, options),
      flush: () => alive().flush(),
      getSize: () => alive().getSize(),
      truncate: (size) => alive().truncate(size),
      close: () => {
        if (isOpen) this.opened--
        isOpen = false
      },
    }
  }
}
class FakeDirectory implements Directory {
  private readonly run: number
  constructor(
    private readonly storage: FakeStorage,
    readonly site: number,
  ) {
    this.run = storage.run
  }
  async isSameEntry(other: Directory): Promise<boolean> {
    if (this.run !== this.storage.run)
      throw new DOMException("the root has ended", "InvalidStateError")
    if (this.storage.wrong > 0) {
      this.storage.wrong--
      return false
    }
    return (other as FakeDirectory).site === this.site
  }
  async *keys(): AsyncIterable<string> {
    this.storage.calls.push("keys")
    yield* this.storage.files.keys()
  }
  async getFileHandle(name: string, { create = false } = {}): Promise<unknown> {
    this.storage.calls.push(create ? "create" : "look")
    if (!create && !this.storage.files.has(name))
      throw new DOMException("no such file", "NotFoundError")
    if (!this.storage.files.has(name)) this.storage.files.set(name, new MemoryFile())
    return { createSyncAccessHandle: async () => this.storage.handle(name) }
  }
}
const open = async (storage: FakeStorage): Promise<VolumeFile> =>
  VolumeFile.open("main", await VolumeFile.root(storage), storage)

test("a volume is found again under the name it was given", async () => {
  const storage = new FakeStorage()
  storage.files.set("mainly", new MemoryFile())
  const file = await open(storage)
  file.write(new Uint8Array([1, 2, 3]), { at: 0 })
  expect((await open(storage)).getSize()).toBe(3)
  expect(storage.files.size).toBe(2)
})

test("whoever asks whether a volume is there makes none", async () => {
  const storage = new FakeStorage()
  storage.files.set("mainly", new MemoryFile())
  expect(await isVolumeThere("main", storage)).toBe(false)
  expect(storage.files.size).toBe(1)
  await open(storage)
  expect(await isVolumeThere("main", storage)).toBe(true)
})
test("a clear that the handle does not notice is noticed, without a step that could hurt the next tab's files", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  expect(await file.isCurrent()).toBe(true)
  storage.site++
  storage.files = new Map([["next", new MemoryFile()]])
  storage.calls.length = 0
  expect(await file.isCurrent()).toBe(false)
  expect(file.isLost).toBe(false)
  expect(storage.calls).toEqual([])
})

test("a device that fails is not taken for a handle that has ended, though browsers name both errors alike", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  for (const kept of storage.files.values())
    kept.flush = () => {
      throw new DOMException("flush failed", "InvalidStateError")
    }
  expect(() => file.flush()).toThrow("flush failed")
  expect(file.isLost).toBe(false)
})

test("a read that fails without an error, as in Firefox, is not taken for a file that ends there", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  file.write(new Uint8Array(5000).fill(1), { at: 0 })
  expect(file.read(new Uint8Array(4096), { at: 4096 })).toBe(904)
  expect(file.read(new Uint8Array(4096), { at: 8192 })).toBe(0)
  for (const kept of storage.files.values()) kept.read = () => 32631
  expect(() => file.read(new Uint8Array(4096), { at: 0 })).toThrow("the device cannot read")
  expect(file.isLost).toBe(false)
})

test("a restart of the browser's storage is no clear", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  file.write(new Uint8Array([1, 2, 3]), { at: 0 })
  storage.run++
  storage.site++
  expect(() => file.flush()).toThrow(HandleLost)
  expect(file.isLost).toBe(true)
  storage.calls.length = 0
  expect(await file.reopen()).toBe(true)
  expect(storage.calls).toEqual(["look"])
  expect(file.isLost).toBe(false)
  expect(file.getSize()).toBe(3)
  expect(await file.isCurrent()).toBe(true)
})

test("a restart that only the comparison shows is found by asking the handle", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  storage.run++
  expect(await file.isCurrent()).toBe(false)
  expect(file.isLost).toBe(true)
  expect(await file.reopen()).toBe(true)
  expect(await file.isCurrent()).toBe(true)
})

const LATE_ANSWERS: Record<string, (storage: FakeStorage) => void> = {
  "fails, because the browser's storage has restarted,": (storage) => void storage.run++,
  "says that the site has another root": (storage) => void (storage.wrong = 2),
}
for (const [says, happens] of Object.entries(LATE_ANSWERS))
  test(`an answer that ${says} is not about a file that was opened again before it came`, async () => {
    const storage = new FakeStorage()
    const file = await open(storage)
    const answers = Promise.withResolvers<void>()
    storage.answersAfter = answers.promise
    const answer = file.isCurrent()
    storage.answersAfter = undefined
    file.close()
    happens(storage)
    expect(await file.reopen()).toBe(true)
    answers.resolve()
    expect(await answer).toBe(true)
    expect(file.isLost).toBe(false)
    expect(file.getSize()).toBe(0)
  })

test("a file that is gone after the handle has ended is not made again", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  storage.run++
  storage.site++
  storage.files.clear()
  expect(await file.isCurrent()).toBe(false)
  expect(await file.reopen()).toBe(false)
  expect(storage.files.size).toBe(0)
})

test("one wrong comparison and lookups that fail for a while are no clear", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  storage.wrong = 1
  expect(await file.isCurrent()).toBe(true)
  storage.failing = 3
  expect(await file.isCurrent()).toBe(false)
  expect(file.isLost).toBe(true)
  storage.failing = 3
  storage.run++
  expect(await file.reopen()).toBe(true)
})

test("whoever waited for the volume through a clear does not open it", async () => {
  const storage = new FakeStorage()
  const root = await VolumeFile.root(storage)
  storage.site++
  await expect(VolumeFile.open("main", root, storage)).rejects.toThrow(SiteCleared)
  expect(storage.calls).toEqual([])
})

test("a clear that waits for the file to be closed gets it closed, and then the volume is gone", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  storage.isClearing = true
  expect(await file.isCurrent()).toBe(false)
  expect(storage.opened).toBe(0)
  expect(file.isLost).toBe(true)
  expect(await file.reopen()).toBe(false)
})

test("a lookup that fails around a clear does not make it look for the file by its name", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  storage.site++
  storage.failing = 3
  storage.calls.length = 0
  expect(await file.isCurrent()).toBe(false)
  expect(file.isLost).toBe(false)
  expect(storage.calls).toEqual([])
})

test("a browser that does not say how much room there is leaves that open", async () => {
  const storage = new FakeStorage()
  const file = await open(storage)
  expect(await file.bytesLeft()).toBeUndefined()
  storage.estimated = new TypeError("not here")
  expect(await file.bytesLeft()).toBeUndefined()
  storage.estimated = { quota: 1000, usage: 400 }
  expect(await file.bytesLeft()).toBe(600)
  storage.estimated = { quota: 1000, usage: 1400 }
  expect(await file.bytesLeft()).toBe(0)
})
