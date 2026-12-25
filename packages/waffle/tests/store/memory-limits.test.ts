/** Files in memory cannot leave the tables, so beside a saved volume they may have only a part of them. */
import { expect, test } from "bun:test"
import {
  check,
  checkDisk,
  FIRST_VOLUME,
  Head,
  layoutOf,
  MountField,
  type MountOptions,
  mountRow,
  newStat,
  OpenFlag,
  PAGE,
  type Room,
  RoomKind,
  ROOT_INO,
  SharedStore,
  SOURCE_WORDS,
  StoreErrno,
  Volumes,
} from "../kernel/core.ts"
import { openVolume } from "../../store/disk/volume.ts"
import { setSource } from "./elsewhere.ts"
import { MemoryFile } from "./memory-file.ts"
import { type Mounted, mounted } from "./mounted.ts"

const SIZES = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
/** Half of each. */
const MOST = { inodes: 128, slots: 256 }
const [PROGRAMS, STOPPED, NEXT, DISK] = [1, 2, 3, 9] as const
const NEW = OpenFlag.CREAT | OpenFlag.WRITE
const FULL = -StoreErrno.NOSPC
/** With its own slot it takes three. */
const LONG = "a-name-that-does-not-fit-into-one-slot-of-the-table".padEnd(100, "-")
const LONG_SLOTS = 3
/** A directory comes into the tables whole, so none has many. */
const DIRS = 20
const SAVED = 60
const savedPath = (i: number): string => `/saved/${i % DIRS}/${i}`

type Act = (store: SharedStore, name: string) => number
const put: Act = (store, path) => {
  const handle = store.open(ROOT_INO, path, NEW, 0o644)
  return handle < 0 ? handle : store.close(handle)
}
const link: Act = (store, path) => store.link(ROOT_INO, "/m/file", ROOT_INO, path)
/** Ways to make names, and how many of each fit beside `/m` itself and `/m/file`. */
const WAYS: Readonly<Record<string, { act: Act; fits: number }>> = {
  files: { act: put, fits: MOST.inodes - 2 },
  directories: { act: (store, path) => store.mkdir(ROOT_INO, path, 0o755), fits: MOST.inodes - 2 },
  names: { act: link, fits: MOST.slots - 1 },
  "long names": {
    act: (store, path) => link(store, `${path}${LONG}`),
    fits: Math.floor((MOST.slots - 1) / LONG_SLOTS),
  },
  "links with a long text": {
    act: (store, path) => store.symlink(`/${LONG}`, ROOT_INO, path),
    fits: Math.floor((MOST.slots - 1) / LONG_SLOTS),
  },
}

/** A saved volume with some files, and one in memory at `/m`. */
function beside(): Mounted {
  const both = mounted(new MemoryFile(), SIZES)
  const { store } = both
  for (const path of ["/m", "/saved"]) expect(store.mkdir(ROOT_INO, path, 0o755)).toBe(0)
  for (let i = 0; i < DIRS; i++) expect(store.mkdir(ROOT_INO, `/saved/${i}`, 0o755)).toBe(0)
  for (let i = 0; i < SAVED; i++) expect(put(store, savedPath(i))).toBe(0)
  store.sync()
  expect(new Volumes(store).mount("/m")).toBeGreaterThan(FIRST_VOLUME)
  expect(put(store, "/m/file")).toBe(0)
  return both
}
/** One without a saved volume. */
function inMemory(): { store: SharedStore } {
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  SharedStore.format(memory, at, false)
  return { store: new SharedStore(memory, at, PROGRAMS) }
}
const countsOf = ({ w }: SharedStore): number[] => [w[Head.MEMORY_INODES]!, w[Head.MEMORY_SLOTS]!]
/** How many it makes until there is no room. */
function fill(store: SharedStore, act: Act, prefix = ""): number {
  for (let i = 0; ; i++) {
    const errno = act(store, `/m/${prefix}${i}`)
    if (errno === 0) continue
    expect(errno).toBe(FULL)
    return i
  }
}
function roomAt(store: SharedStore, path: string): Room {
  const stat = newStat()
  expect(store.stat(ROOT_INO, path, true, stat)).toBe(0)
  const room = { kind: RoomKind.MEMORY, blocks: 0, free: 0, available: 0, files: 0, freeFiles: 0 }
  store.room(store.volumeOf(stat.row), room)
  return room
}

for (const [what, { act, fits }] of Object.entries(WAYS))
  test(`${what} in memory leave the saved volume its part`, () => {
    const { store, disk } = beside()
    expect(fill(store, act)).toBe(fits)
    expect(check(store)).toEqual([])
    // More than the tables have room for beside those: they come and go.
    for (let i = SAVED; i < SIZES.inodes; i++) {
      expect(put(store, savedPath(i))).toBe(0)
      if (i % SAVED === 0) store.sync()
    }
    store.sync()
    for (let i = 0; i < SIZES.inodes; i++)
      expect(store.stat(ROOT_INO, savedPath(i), true, newStat())).toBe(0)
    expect(check(store)).toEqual([])
    expect(checkDisk(store, disk)).toEqual([])
    // What is deleted makes room, and an unmount gives back everything.
    expect(store.unlink(ROOT_INO, "/m/file")).toBe(0)
    expect(put(store, "/m/other")).toBe(0)
    expect(new Volumes(store).unmount("/m")).toBe(0)
    expect(countsOf(store)).toEqual([0, 0])
    expect(check(store)).toEqual([])
  })

test("all volumes in memory have one limit together", () => {
  const { store } = beside()
  const volumes = new Volumes(store)
  expect(store.mkdir(ROOT_INO, "/n", 0o755)).toBe(0)
  expect(volumes.mount("/n")).toBeGreaterThan(FIRST_VOLUME)
  expect(fill(store, put)).toBe(MOST.inodes - 3)
  expect(put(store, "/n/a")).toBe(FULL)
  expect(store.mkdir(ROOT_INO, "/o", 0o755)).toBe(0)
  expect(volumes.mount("/o")).toBe(FULL)
  expect(volumes.unmount("/m")).toBe(0)
  expect(put(store, "/n/a")).toBe(0)
  expect(check(store)).toEqual([])
})

test("a rename needs no room for the name that it gives back", () => {
  const { store } = beside()
  const long = (name: string): string => `/m/${name}${LONG}`
  expect(link(store, long("a"))).toBe(0)
  fill(store, link)
  const move = (from: string, to: string): number => store.rename(ROOT_INO, from, ROOT_INO, to)
  expect(move("/m/0", "/m/zero")).toBe(0)
  expect(move(long("a"), long("b"))).toBe(0)
  expect(countsOf(store)[1]).toBe(MOST.slots)
  // It would need more than it gives back, and changes nothing.
  expect(move("/m/1", long("c"))).toBe(FULL)
  expect(store.stat(ROOT_INO, "/m/1", true, newStat())).toBe(0)
  expect(store.symlink("x", ROOT_INO, "/m/x")).toBe(FULL)
  // The replaced name counts too.
  expect(store.unlink(ROOT_INO, "/m/1")).toBe(0)
  expect(store.unlink(ROOT_INO, "/m/2")).toBe(0)
  expect(store.symlink("x", ROOT_INO, "/m/x")).toBe(0)
  expect(move("/m/x", long("b"))).toBe(0)
  expect(check(store)).toEqual([])
})

test("a file whose contents are elsewhere needs a slot to say where", () => {
  const { store } = beside()
  const handle = store.open(ROOT_INO, "/m/file", OpenFlag.READ | OpenFlag.WRITE, 0)
  const hash = new Int32Array(SOURCE_WORDS).fill(1)
  fill(store, link)
  expect(setSource(store, handle, hash, PAGE)).toBe(FULL)
  expect(store.unlink(ROOT_INO, "/m/0")).toBe(0)
  expect(setSource(store, handle, hash, PAGE)).toBe(0)
  expect(put(store, "/m/0")).toBe(FULL)
  expect(check(store)).toEqual([])
  // It gives the slot back when its contents have come.
  expect(setSource(store, handle, undefined, 0)).toBe(0)
  expect(put(store, "/m/0")).toBe(0)
  expect(check(store)).toEqual([])
})

test("a deleted file counts until it is closed", () => {
  const { store } = beside()
  const handle = store.open(ROOT_INO, "/m/file", OpenFlag.READ, 0)
  const before = countsOf(store)
  expect(store.unlink(ROOT_INO, "/m/file")).toBe(0)
  expect(countsOf(store)).toEqual([before[0]!, before[1]! - 1])
  expect(check(store)).toEqual([])
  expect(store.close(handle)).toBe(0)
  expect(countsOf(store)[0]).toBe(before[0]! - 1)
  expect(check(store)).toEqual([])
})

test("statfs says how many files fit, and nothing where there is no such limit", () => {
  const { store } = beside()
  expect(roomAt(store, "/")).toMatchObject({ files: 0, freeFiles: 0 })
  expect(roomAt(store, "/m")).toMatchObject({ files: MOST.inodes, freeFiles: MOST.inodes - 2 })
  fill(store, put)
  expect(roomAt(store, "/m")).toMatchObject({ files: MOST.inodes, freeFiles: 0 })
  expect(store.unlink(ROOT_INO, "/m/0")).toBe(0)
  expect(roomAt(store, "/m")).toMatchObject({ freeFiles: 1 })
  // Names can end first.
  fill(store, link, "name")
  expect(roomAt(store, "/m")).toMatchObject({ files: MOST.inodes, freeFiles: 0 })
})

test("without a saved volume files in memory have all of the tables", () => {
  const { store } = inMemory()
  expect(store.mkdir(ROOT_INO, "/m", 0o755)).toBe(0)
  expect(new Volumes(store).mount("/m")).toBeGreaterThan(FIRST_VOLUME)
  expect(fill(store, put)).toBeGreaterThan(MOST.inodes)
  expect(roomAt(store, "/m")).toMatchObject({ files: 0, freeFiles: 0 })
  expect(check(store)).toEqual([])
})

// ---- A Worker that stops ----

class Stop extends Error {}
/** Ends before its `left`th change of a word. */
class StoppingStore extends SharedStore {
  left = Infinity
  protected override set(address: number, value: number): void {
    if (this.left-- <= 0) throw new Stop()
    super.set(address, value)
  }
}
const STOPPED_ACTS: Readonly<Record<string, (store: SharedStore) => number>> = {
  "make a file with a long name": (store) => put(store, `/m/${LONG}`),
  "make a link with a long text": (store) => store.symlink(`/${LONG}`, ROOT_INO, "/m/link"),
  "give a second name": (store) => link(store, `/m/${LONG}`),
  "rename onto another": (store) => store.rename(ROOT_INO, "/m/file", ROOT_INO, `/m/old${LONG}`),
  "delete a file with a long name": (store) => store.unlink(ROOT_INO, `/m/old${LONG}`),
  "delete a link": (store) => store.unlink(ROOT_INO, "/m/oldlink"),
  unmount: (store) => new Volumes(store).unmount("/m"),
}
/** Whether it came to the end before that. */
function runs(store: StoppingStore, act: (store: SharedStore) => number): boolean {
  try {
    expect(act(store)).toBe(0)
    return true
  } catch (error) {
    if (!(error instanceof Stop)) throw error
    return false
  }
}
for (const [what, act] of Object.entries(STOPPED_ACTS))
  test(`the counts are right after a Worker stopped anywhere: ${what}`, () => {
    const { store } = beside()
    expect(put(store, `/m/old${LONG}`)).toBe(0)
    expect(store.symlink(`/${LONG}`, ROOT_INO, "/m/oldlink")).toBe(0)
    store.sync()
    const { memory, at } = store
    const all = new Uint8Array(memory)
    const before = all.slice()
    let steps = 0
    for (let isDone = false; !isDone; steps++) {
      all.set(before)
      const stopping = new StoppingStore(memory, at, STOPPED)
      stopping.left = steps
      isDone = runs(stopping, act)
      const next = new SharedStore(memory, at, NEXT)
      next.recover(STOPPED)
      expect(check(next)).toEqual([])
      // It can be that only its files were left to free. This frees them too.
      const isLeft = new Volumes(next).unmount("/m") === 0
      expect(isLeft || what === "unmount").toBe(true)
      expect(countsOf(next)).toEqual([0, 0])
    }
    expect(steps).toBeGreaterThan(10)
  })

// ---- The budget ----

test.each([2 ** 31, 2 ** 40, Number.MAX_SAFE_INTEGER])(
  "a budget of %p pages is a lot",
  (memoryPages) => {
    const at = layoutOf(SIZES)
    const memory = new SharedArrayBuffer(at.bytes)
    const disk = openVolume(memory, at, DISK, new MemoryFile(), memoryPages)
    const store = new SharedStore(memory, at, PROGRAMS)
    store.onSync = () => disk.commit()
    store.loader = disk.loader
    expect(store.w[mountRow(FIRST_VOLUME) + MountField.LIMIT]).toBeGreaterThanOrEqual(2 ** 31 - 1)
    expect(store.mkdir(ROOT_INO, "/m", 0o755)).toBe(0)
    expect(new Volumes(store).mount("/m")).toBeGreaterThan(FIRST_VOLUME)
    const handle = store.open(ROOT_INO, "/m/file", NEW, 0o644)
    expect(store.write(handle, new Uint8Array(PAGE), 0)).toBe(PAGE)
  },
)

// The last one is more than the whole cache, so the disk Worker has to keep most of it.
test.each([12, SIZES.pages / 2 + 12, SIZES.pages * 2])(
  "beside a saved volume all mounts share a budget of %p pages, and no page is missing",
  (memoryPages) => {
    const at = layoutOf(SIZES)
    const memory = new SharedArrayBuffer(at.bytes)
    const disk = openVolume(memory, at, DISK, new MemoryFile(), memoryPages)
    const store = new SharedStore(memory, at, PROGRAMS)
    store.onSync = () => disk.commit()
    store.loader = disk.loader
    const volumes = new Volumes(store)
    for (const path of ["/m", "/n"]) {
      expect(store.mkdir(ROOT_INO, path, 0o755)).toBe(0)
      expect(volumes.mount(path, { pages: memoryPages })).toBeGreaterThan(FIRST_VOLUME)
    }
    // Pages of files, without those that only say where these are.
    const fill = (path: string, most: number): number => {
      const handle = store.open(ROOT_INO, path, NEW, 0o644)
      let pages = 0
      while (pages < most && store.write(handle, new Uint8Array(PAGE), pages * PAGE) === PAGE)
        pages++
      expect(store.close(handle)).toBe(0)
      return pages
    }
    const taken = (): number => store.w[mountRow(FIRST_VOLUME) + MountField.PAGES]!
    expect(fill("/m/a", 5)).toBe(5)
    fill("/n/a", memoryPages)
    expect(taken()).toBe(memoryPages)
    expect([fill("/m/b", 1), fill("/n/b", 1)]).toEqual([0, 0])
    expect(fill("/saved", 20)).toBe(20)
    expect(store.unlink(ROOT_INO, "/m/a")).toBe(0)
    expect(fill("/n/b", 9)).toBe(5)
    expect(check(store)).toEqual([])
  },
)

/** Volumes in memory beside a saved one, when all together may have `memoryPages`. */
function inBudget(memoryPages: number, volumes: Readonly<Record<string, MountOptions>>) {
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK, new MemoryFile(), memoryPages)
  const store = new SharedStore(memory, at, PROGRAMS)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  for (const [path, options] of Object.entries(volumes)) {
    expect(store.mkdir(ROOT_INO, path, 0o755)).toBe(0)
    expect(new Volumes(store).mount(path, options)).toBeGreaterThan(FIRST_VOLUME)
  }
  return store
}
/** Files of one page, until there is no room. Answers how many. */
function fillPages(store: SharedStore, path: string): number {
  for (let count = 0; ; count++) {
    const handle = store.open(ROOT_INO, `${path}/${count}`, NEW, 0o644)
    const written = store.write(handle, new Uint8Array(PAGE), 0)
    expect(store.close(handle)).toBe(0)
    if (written === PAGE) continue
    expect(written).toBe(FULL)
    return count
  }
}

test.each([0, 1, 12])(
  "the system's own files have their room beside a budget of %p pages, full or not",
  (memoryPages) => {
    const OWN = 5
    const store = inBudget(memoryPages, { "/m": {}, "/own": { pages: OWN, hasOwnRoom: true } })
    expect(roomAt(store, "/own")).toMatchObject({ blocks: OWN, free: OWN, available: OWN })
    expect(fillPages(store, "/m")).toBe(memoryPages)
    expect(roomAt(store, "/own")).toMatchObject({ blocks: OWN, free: OWN, available: OWN })
    // As many as it may have and no more, and nothing of the budget.
    expect(fillPages(store, "/own")).toBe(OWN)
    expect(roomAt(store, "/own")).toMatchObject({ blocks: OWN, free: 0, available: 0 })
    expect(store.w[mountRow(FIRST_VOLUME) + MountField.PAGES]).toBe(memoryPages)
    // What is deleted there is no room for programs.
    expect(store.unlink(ROOT_INO, "/own/0")).toBe(0)
    expect(roomAt(store, "/own")).toMatchObject({ free: 1 })
    expect(store.w[mountRow(FIRST_VOLUME) + MountField.PAGES]).toBe(memoryPages)
    // Whatever is mounted next in its row is an ordinary one.
    const volumes = new Volumes(store)
    expect(volumes.unmount("/own")).toBe(0)
    expect(volumes.mount("/own")).toBeGreaterThan(FIRST_VOLUME)
    expect(fillPages(store, "/own")).toBe(0)
    expect(check(store)).toEqual([])
  },
)

test.each([12, SIZES.pages / 2 + 12])(
  "a mount without a limit of its own may have the whole budget of %p pages",
  (memoryPages) => {
    const store = inBudget(memoryPages, { "/m": {} })
    expect(roomAt(store, "/m")).toMatchObject({ blocks: memoryPages, free: memoryPages })
  },
)
