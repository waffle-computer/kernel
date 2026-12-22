import { expect, test } from "bun:test"
import { check, checkDisk } from "../src/shared/check.ts"
import type { SharedDisk } from "../src/shared/disk.ts"
import { HandleLost } from "../src/shared/disk-file.ts"
import { doubtFile, fileState, letGo, takeBack } from "../src/shared/disk-hold.ts"
import { type OpenFile, runDisk } from "../src/shared/disk-loop.ts"
import { FileState, Head, LoadField, LoadState, layoutOf, PAGE, type Sizes } from "../src/shared/layout.ts"
import { SharedStore } from "../src/shared/shared-store.ts"
import { openVolume } from "../src/shared/volume.ts"
import { Errno, newStat, OpenFlag, ROOT_INO } from "../src/store.ts"
import { MemoryFile } from "./memory-file.ts"

const DISK = 9
const SIZES: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ

/** An open file whose handle ends at chosen calls, as WebKit's does when its network process restarts. */
class EndingFile implements OpenFile {
  isLost = false
  calls = 0
  reopened = 0
  /** The site's data was cleared, and the handle does not notice. */
  isCleared = false
  constructor(readonly memory: MemoryFile, private readonly endsAt: (call: number) => boolean = () => false) {}
  private call<T>(work: () => T): T {
    if (!this.isLost && this.endsAt(++this.calls)) this.isLost = true
    if (this.isLost) throw new HandleLost("ended")
    return work()
  }
  read(into: Uint8Array, options: { at: number }): number { return this.call(() => this.memory.read(into, options)) }
  write(from: Uint8Array, options: { at: number }): number { return this.call(() => this.memory.write(from, options)) }
  flush(): void { this.call(() => this.memory.flush()) }
  getSize(): number { return this.call(() => this.memory.getSize()) }
  truncate(size: number): void { this.call(() => this.memory.truncate(size)) }
  close(): void { this.isLost = true }
  async isCurrent(): Promise<boolean> { return !this.isCleared }
  async reopen(): Promise<boolean> {
    if (this.isCleared) return false
    this.isLost = false
    this.reopened++
    return true
  }
}

/** Where a program waits for the disk Worker, which has the same thread here. */
type Program = (system: System) => Generator<void>
interface System { store: SharedStore; disk: SharedDisk; w: Int32Array; locks: string[] }
const FINISHED = "the program has finished"

/** Run a program and the disk Worker's loop by turns, until one of them ends. Tells how. */
async function run(file: OpenFile, program: Program, checkpointAt = 1 << 30): Promise<string> {
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK, file)
  disk.checkpointAt = checkpointAt
  const w = new Int32Array(memory)
  const locks: string[] = []
  const steps = program({ store: new SharedStore(memory, at, 1), disk, w, locks })
  const loop = runDisk({
    w, at, owner: DISK, disk, file,
    sleep: () => { if (steps.next().done) throw new Error(FINISHED) },
    takeLock: async () => void locks.push("taken"),
    giveLockBack: async () => void locks.push("given"),
  })
  const how = await loop.catch((error: Error) => error.message)
  if (how === FINISHED) return how
  // Whoever waited is told by now, whatever happened.
  try {
    while (!steps.next().done);
  } catch (error) {
    throw new Error(`the program failed after the disk's end: ${how}`, { cause: error })
  }
  return how
}
function* sync({ store }: System, expected = 0): Generator<void> {
  const ticket = store.askSync()
  while (Atomics.load(store.w, Head.SYNC_DONE) - ticket < 0) yield
  expect(store.waitSync(ticket)).toBe(expected)
}
function put(store: SharedStore, path: string, value: number, pages = 3): void {
  const h = store.open(ROOT_INO, path, NEW, 0o644)
  expect(h).toBeGreaterThan(0)
  expect(store.write(h, new Uint8Array(pages * PAGE).fill(value), 0)).toBe(pages * PAGE)
  store.close(h)
}
function valueOf(store: SharedStore, path: string, pages = 3): number {
  const h = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (h < 0) return h
  const into = new Uint8Array(pages * PAGE)
  expect(store.read(h, into, 0)).toBe(into.length)
  store.close(h)
  return into.every((b) => b === into[0]) ? into[0]! : NaN
}
/** What a new page finds after a crash that loses everything that was not flushed. */
function afterCrash(memory: MemoryFile): SharedStore {
  const at = layoutOf(SIZES)
  const shared = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(shared, at, DISK, memory.crashed(() => false))
  const store = new SharedStore(shared, at, 1)
  store.loader = { load: (ino, first, count) => disk.load(ino, first, count) }
  return store
}

const ROUNDS = 12
const busy = (memory: MemoryFile): Program => function* (system) {
  const { store, disk } = system
  for (let i = 0; i < ROUNDS; i++) {
    put(store, `/f${i % 5}`, i + 1)
    if (i % 4 === 3 && i > 3) expect(store.unlink(ROOT_INO, `/f${(i + 1) % 5}`)).toBe(0)
    yield* sync(system)
    expect(valueOf(afterCrash(memory), `/f${i % 5}`)).toBe(i + 1)
  }
  for (let i = 0; i < 20; i++) yield
  expect(check(store)).toEqual([])
  expect(checkDisk(store, disk)).toEqual([])
}

test("a handle that ends at any call is opened again, and every answered sync is on disk", async () => {
  const whole = new EndingFile(new MemoryFile())
  expect(await run(whole, busy(whole.memory), 1 << 14)).toBe(FINISHED)
  expect(whole.calls).toBeGreaterThan(50)
  // Mounting comes first. A mount whose handle ends just fails, and the page tries again.
  const mounted = new EndingFile(new MemoryFile())
  openVolume(new SharedArrayBuffer(layoutOf(SIZES).bytes), layoutOf(SIZES), DISK, mounted)
  for (let end = mounted.calls + 1; end <= whole.calls; end++) {
    const file = new EndingFile(new MemoryFile(), (call) => call === end)
    expect(await run(file, busy(file.memory), 1 << 14)).toBe(FINISHED)
    expect(file.reopened).toBe(1)
  }
})

test("a handle that ends again and again does not stop the volume", async () => {
  for (const every of [23, 31, 47]) {
    const file = new EndingFile(new MemoryFile(), (call) => call % every === 0)
    expect(await run(file, busy(file.memory), 1 << 14)).toBe(FINISHED)
    expect(file.reopened).toBeGreaterThan(1)
  }
})

test("a volume that was let go is taken back, with what programs did meanwhile", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w, locks } = system
    put(store, "/before", 1)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    expect(locks).toEqual(["given"])
    expect(file.isLost).toBe(true)
    // Saved before it was closed.
    expect(valueOf(afterCrash(file.memory), "/before")).toBe(1)
    put(store, "/meanwhile", 2)
    const ticket = store.askSync()
    const before = newStat()
    expect(store.stat(ROOT_INO, "/before", true, before)).toBe(0)
    const load = Head.LOADS + 1 * LoadField.WORDS
    w.set([before.ino, 0, 1], load + LoadField.INODE)
    Atomics.store(w, load + LoadField.STATE, LoadState.ASKED)
    for (let i = 0; i < 5; i++) yield
    expect(w[Head.SYNC_DONE]! - ticket).toBeLessThan(0)
    expect(w[load + LoadField.STATE]).toBe(LoadState.ASKED)
    takeBack(w)
    while (w[Head.SYNC_DONE]! - ticket < 0) yield
    expect(w[load + LoadField.STATE]).toBe(LoadState.DONE)
    expect(w[load + LoadField.ERRNO]).toBe(0)
    expect(fileState(w)).toBe(FileState.OPEN)
    expect(locks).toEqual(["given", "taken"])
    expect(valueOf(afterCrash(file.memory), "/meanwhile")).toBe(2)
  })
  expect(how).toBe(FINISHED)
})

test("taking a volume back that somebody else wrote to ends the mount, and theirs stays whole", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w } = system
    put(store, "/mine", 1)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    const at = layoutOf(SIZES)
    const memory = new SharedArrayBuffer(at.bytes)
    const other = openVolume(memory, at, DISK, file.memory)
    put(new SharedStore(memory, at, 1), "/theirs", 7)
    expect(other.commit()).toBe(0)
    put(store, "/late", 2)
    const ticket = store.askSync()
    takeBack(w)
    while (Atomics.load(w, Head.SYNC_DONE) - ticket < 0) yield
    expect(store.waitSync(ticket)).toBe(-Errno.IO)
    expect(fileState(w)).toBe(FileState.CHANGED)
  })
  expect(how).toContain("somebody else has written")
  const after = afterCrash(file.memory)
  expect(valueOf(after, "/theirs")).toBe(7)
  expect(valueOf(after, "/mine")).toBe(1)
  expect(valueOf(after, "/late")).toBe(-Errno.NOENT)
})

test("reading a volume in between does not keep its owner from taking it back", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w } = system
    put(store, "/mine", 1)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield
    const at = layoutOf(SIZES)
    openVolume(new SharedArrayBuffer(at.bytes), at, DISK, file.memory).commit()
    takeBack(w)
    put(store, "/late", 2)
    yield* sync(system)
  })
  expect(how).toBe(FINISHED)
  expect(valueOf(afterCrash(file.memory), "/late")).toBe(2)
})

test("after the site's data was cleared, a sync fails although the handle still takes everything", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w } = system
    put(store, "/a", 1)
    yield* sync(system)
    file.isCleared = true
    doubtFile(w)
    put(store, "/a", 2)
    yield* sync(system, -Errno.IO)
    expect(fileState(w)).toBe(FileState.CLEARED)
    expect(file.reopened).toBe(0)
    // What is in memory can still be read.
    expect(valueOf(store, "/a")).toBe(2)
  })
  expect(how).toContain("cleared")
})

test("a clear that nobody noticed is found out a second later", async () => {
  const file = new EndingFile(new MemoryFile())
  const how = await run(file, function* (system) {
    const { store, w } = system
    file.isCleared = true
    const until = performance.now() + 1100
    while (performance.now() < until) yield
    put(store, "/a", 1)
    yield* sync(system, -Errno.IO)
    expect(fileState(w)).toBe(FileState.CLEARED)
  })
  expect(how).toContain("cleared")
})
