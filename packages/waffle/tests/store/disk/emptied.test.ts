/** A saved volume begins with an empty `/tmp`. What was in the old one is freed in steps, wherever the page ends meanwhile. */
import { afterAll, expect, test } from "bun:test"
import { check } from "../../kernel/audit/store.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import {
  FileType,
  newStat,
  OpenFlag,
  Errno as StoreErrno,
  Time,
} from "../../../kernel/tables/files.ts"
import { Head, PAGE } from "../../../kernel/tables/store.ts"
import { USER } from "../../../kernel/tables/layout.ts"
import { isInRust } from "../../kernel/core/files.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { lostSince } from "../../../store/disk/disk-hold.ts"
import { leadsToSame, R, readRoots } from "../../../store/disk/root.ts"
import { msOf, nsAt, nsOf } from "../../../store/time.ts"
import { badAt } from "../bad-file.ts"
import { MemoryFile } from "../memory-file.ts"
import { beside, type Mounted, mounted, rescued } from "../mounted.ts"
import type { Programs } from "../programs.ts"
import { isLog, Recorder } from "../recorder.ts"

await chooseForFile(afterAll)

const SIZES = { inodes: 512, pages: 512 }
const MODE = 0o1777
const EMPTIED = { name: "tmp", mode: MODE, owner: USER }
const NEW = OpenFlag.CREAT | OpenFlag.WRITE

interface System extends Mounted {
  /** The words that all of them see. */
  readonly head: Int32Array
}
const open = (file: MemoryFile): System => mount(file, EMPTIED)
/** As a volume that has no folder to empty. */
const openAsIs = (file: MemoryFile): System => mount(file, undefined)
function mount(file: MemoryFile, emptied: typeof EMPTIED | undefined): System {
  const both = mounted(file, SIZES, emptied)
  return { head: both.store.w, ...both }
}
/** Saves something of its own. Only then may this mount delete what is left of the old folder. */
function own({ store }: System): void {
  expect(store.chmod("/", 0o755)).toBe(0)
  expect(store.sync()).toBe(0)
}
/** Saves what has changed. Then everything that nobody waits for, with a commit after each step. */
function rest({ store, disk }: System): void {
  expect(store.sync()).toBe(0)
  while (disk.step()) if (disk.isGathering) disk.commit()
  expect(store.sync()).toBe(0)
}
function put(store: Programs, path: string, pages = 1): void {
  const handle = store.open(path, NEW, 0o644)
  expect(handle).toBeGreaterThan(0)
  const bytes = new Uint8Array(pages * PAGE).fill(path.length)
  if (pages > 0) expect(store.write(handle, bytes, 0)).toBe(bytes.length)
  expect(store.close(handle)).toBe(0)
}
function statOf(store: Programs, path: string) {
  const stat = newStat()
  const errno = store.stat(path, false, stat)
  return errno < 0 ? errno : stat
}
function changedAt(store: Programs, path: string): bigint {
  const stat = newStat()
  expect(store.stat(path, false, stat)).toBe(0)
  return nsAt(stat.times, Time.MODIFIED)
}
function statOfOpen(store: Programs, handle: number) {
  const stat = newStat()
  expect(store.fstat(handle, stat)).toBe(0)
  return stat
}
const isThere = (store: Programs, path: string): boolean => typeof statOf(store, path) !== "number"
function namesIn(store: Programs, path: string): string[] {
  const handle = store.open(path, OpenFlag.READ | OpenFlag.DIRECTORY, 0)
  expect(handle).toBeGreaterThan(0)
  const names: string[] = []
  // From behind `.` and `..` on.
  expect(store.readdir(handle, 2, (name) => names.push(name) > 0)).toBe(0)
  expect(store.close(handle)).toBe(0)
  return names
}
const blocksOf = ({ disk }: System): number => disk.space.contents

const FILES = 40
/** Files in one folder. Memory has room for the names of a few such folders. */
const FOLDER = 50
/** Puts files into `/tmp`, some of them in folders. */
function fill(store: Programs, files = FILES): void {
  for (const path of ["/tmp", "/tmp/a", "/tmp/a/b", "/tmp/empty", "/home"])
    expect(store.mkdir(path, 0o755)).toBe(0)
  for (let i = 0; i < files; i++) {
    const more = `/tmp/more${Math.floor(i / FOLDER)}`
    const folder = i < FOLDER ? ["/tmp", "/tmp/a", "/tmp/a/b"][i % 3]! : more
    if (i > 0 && i % FOLDER === 0) {
      expect(store.sync()).toBe(0)
      expect(store.mkdir(more, 0o755)).toBe(0)
    }
    put(store, `${folder}/file${i}`)
  }
  expect(store.symlink("/home/mine", "/tmp/a/link")).toBe(0)
  put(store, "/home/mine", 3)
}
/** A volume whose `/tmp` has something. */
function used(more: (store: Programs) => void = () => {}, files = FILES): MemoryFile {
  const file = new MemoryFile()
  const system = openAsIs(file)
  fill(system.store, files)
  more(system.store)
  rest(system)
  return new MemoryFile(file)
}
function isRight(system: System): void {
  expect(check(system.store)).toEqual([])
  expect(checkDisk(system.store, system.disk)).toEqual([])
  expect(system.disk.index.problems()).toEqual([])
}

test("a start finds an empty folder, and everything else as it was", () => {
  const file = used()
  const before = changedAt(openAsIs(file).store, "/")
  const system = open(file)
  const { store, disk } = system
  expect(changedAt(store, "/")).toBeGreaterThan(before)
  expect(namesIn(store, "/tmp")).toEqual([])
  expect(statOf(store, "/tmp")).toMatchObject({
    type: FileType.DIR,
    mode: MODE,
    uid: USER,
    gid: USER,
    nlink: 2,
  })
  expect(statOf(store, "/home/mine")).toMatchObject({ size: 3 * PAGE })
  expect(namesIn(store, "/").toSorted()).toEqual(["home", "tmp"])
  put(store, "/tmp/file0", 2)
  isRight(system)
  rest(system)
  expect(disk.index.orphans()).toEqual([])
  isRight(system)
  expect(namesIn(store, "/tmp")).toEqual(["file0"])
})

const FLUSHES = 8
test("all blocks of the old contents are free again", () => {
  const file = used()
  const system = open(file)
  const before = blocksOf(system)
  rest(system)
  // A power cut can take the last flushes back, so blocks are free only a few of them later.
  for (let i = 0; i < FLUSHES; i++) {
    expect(system.store.chmod("/home/mine", 0o600 + i)).toBe(0)
    rest(system)
  }
  // Every file had one page of its own.
  expect(before - blocksOf(system)).toBeGreaterThanOrEqual(FILES)
  const never = new MemoryFile()
  const other = openAsIs(never)
  expect(other.store.mkdir("/home", 0o755)).toBe(0)
  put(other.store, "/home/mine", 3)
  rest(other)
  const places = ({ disk }: System): number => {
    let count = 0
    disk.index.eachBlock(() => count++)
    return count
  }
  expect(places(system)).toBe(places(other))
})

test("a page that writes nothing leaves the volume as it was, and the next start does the same", () => {
  const file = used()
  const bytes = file.bytesAt(0, file.getSize())
  for (let i = 0; i < 2; i++) {
    const { store, disk } = open(file)
    expect(namesIn(store, "/tmp")).toEqual([])
    // However long it stays. A hidden page that the volume is from can go on with it.
    while (disk.step()) if (disk.isGathering) disk.commit()
    expect(disk.commits).toBe(0)
  }
  expect(Buffer.compare(file.bytesAt(0, file.getSize()), bytes)).toBe(0)
})

test("with a root record that can't be read, a start names the time of the last save, not the one of the new folder", () => {
  const file = used()
  const { latest } = openAsIs(file).disk.volume
  for (const record of [0, 1]) {
    const { store, disk } = open(badAt(file, record))
    expect(namesIn(store, "/tmp")).toEqual([])
    expect(changedAt(store, "/")).toBeGreaterThan(latest)
    expect([disk.volume.latest, nsAt(disk.volume.doubt!, 0)]).toEqual([latest, latest])
  }
})
test("when contents of the last save can't be read, the first save names the time before that one, not the one of the new folder", () => {
  const file = used()
  const last = openAsIs(file)
  const { latest } = last.disk.volume
  // Then the changes of the two saves have different times.
  while (nsOf(Date.now()) <= latest + 1_000_000n);
  put(last.store, "/last")
  expect(last.store.sync()).toBe(0)
  const { ino } = statOf(last.store, "/last") as { ino: number }
  const { store, disk } = open(badAt(new MemoryFile(file), last.disk.index.blockOf(ino, 0)))
  expect([namesIn(store, "/tmp"), lostSince(store.w)]).toEqual([[], undefined])
  put(store, "/later")
  expect(store.sync()).toBe(0)
  expect([disk.volume.latest > latest, lostSince(store.w)]).toEqual([true, msOf(latest)])
})
test("a folder that is empty stays the same one, and nothing is written for it", () => {
  const file = used()
  const first = open(file)
  own(first)
  rest(first)
  const { ino } = statOf(first.store, "/tmp") as { ino: number }
  const again = open(file)
  expect(statOf(again.store, "/tmp")).toMatchObject({ ino })
  rest(again)
  expect(again.disk.commits).toBe(0)
})

const OTHERS: Readonly<Record<string, (store: Programs) => void>> = {
  "a file": (store) => put(store, "/tmp"),
  "a file with another name": (store) => {
    put(store, "/other")
    expect(store.link("/other", "/tmp")).toBe(0)
  },
  "a link": (store) => {
    expect(store.mkdir("/other", 0o755)).toBe(0)
    put(store, "/other/kept")
    expect(store.symlink("/other", "/tmp")).toBe(0)
  },
  "a folder that others may not write to": (store) => {
    expect(store.mkdir("/tmp", 0o755)).toBe(0)
    expect(store.chown("/tmp", USER, USER)).toBe(0)
  },
  "a folder of somebody else": (store) => {
    expect(store.mkdir("/tmp", 0o755)).toBe(0)
    expect(store.chmod("/tmp", MODE)).toBe(0)
  },
}
test.each(Object.entries(OTHERS))("%s at the place becomes an empty folder", (_, make) => {
  const file = new MemoryFile()
  const before = openAsIs(file)
  make(before.store)
  rest(before)
  const others = namesIn(before.store, "/").filter((name) => name !== "tmp")
  const system = open(new MemoryFile(file))
  expect(statOf(system.store, "/tmp")).toMatchObject({ type: FileType.DIR, mode: MODE, uid: USER })
  expect(namesIn(system.store, "/tmp")).toEqual([])
  expect(namesIn(system.store, "/").toSorted()).toEqual(others.concat("tmp").toSorted())
  own(system)
  rest(system)
  isRight(system)
  if (others.length > 0)
    expect(statOf(system.store, "/other")).toMatchObject({
      nlink: make === OTHERS["a link"] ? 2 : 1,
    })
  expect(isThere(system.store, "/other/kept")).toBe(make === OTHERS["a link"])
})

test("without such a name nothing changes", () => {
  const file = new MemoryFile()
  const before = openAsIs(file)
  put(before.store, "/mine")
  rest(before)
  const system = open(new MemoryFile(file))
  expect(namesIn(system.store, "/")).toEqual(["mine"])
  rest(system)
  isRight(system)
})

// ---- Files that also have a name elsewhere ----

function linked(files = FILES): MemoryFile {
  return used((store) => {
    put(store, "/tmp/shared", 2)
    for (const path of ["/home/shared", "/tmp/twin", "/tmp/a/again"])
      expect(store.link("/tmp/shared", path)).toBe(0)
  }, files)
}
function keepsName(isInMemory: boolean): void {
  const file = linked()
  const system = open(file)
  if (isInMemory) expect(statOf(system.store, "/home/shared")).toMatchObject({ nlink: 4 })
  own(system)
  rest(system)
  expect(statOf(system.store, "/home/shared")).toMatchObject({ nlink: 1, size: 2 * PAGE })
  isRight(system)
  expect(system.store.unlink("/home/shared")).toBe(0)
  rest(system)
  isRight(system)
  const after = open(file)
  expect(isThere(after.store, "/home/shared")).toBe(false)
  isRight(after)
}
const KEEPS_NAME = "a file with a name elsewhere keeps that one, in memory: %p"
test.each([false])(KEEPS_NAME, keepsName)
// The disk Worker in TypeScript drops names and lets others remember the old number of links. The one in Rust doesn't.
const inMemory = isInRust() ? test : test.failing
inMemory.each([true])(KEEPS_NAME, keepsName)

test("a file whose name elsewhere goes meanwhile is freed when nobody has it open any more", () => {
  const system = open(linked())
  const { store, disk } = system
  const handle = store.open("/home/shared", OpenFlag.READ, 0)
  expect(store.unlink("/home/shared")).toBe(0)
  rest(system)
  expect(statOfOpen(store, handle)).toMatchObject({ nlink: 1 })
  const into = new Uint8Array(PAGE)
  expect(store.read(handle, into, PAGE)).toBe(PAGE)
  expect(into[0]).toBe("/tmp/shared".length)
  // Its last name is still in the old folder, where memory does not see it. This is said of the row.
  expect(checkDisk(store, disk)).toEqual([])
  expect(check(store)).toEqual([`inode ${store.inoOf(handle)} nlink 1, want 0`])
  expect(store.close(handle)).toBe(0)
  for (let i = 0; i < 3; i++) rest(system)
  expect(disk.index.orphans()).toEqual([])
  isRight(system)
})

// ---- The page ends ----

/** The same numbers in every run. */
function dice(seed: number): () => number {
  let state = seed
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
    return state / 0x7fffffff
  }
}
/** Hears before each flush. */
class WatchedFile extends MemoryFile {
  onFlush = (): void => {}
  override flush(): void {
    this.onFlush()
    super.flush()
  }
}
test("wherever a power cut ends the page, the next start finds an empty folder, and the rest of the old one goes", () => {
  // So many that they go in several steps, each with a commit.
  const start = linked(700)
  const left: MemoryFile[] = []
  const random = dice(1)
  const file = new WatchedFile(start)
  file.onFlush = () => {
    for (const share of [0, 0.5, 1]) left.push(file.crashed(() => random() < share))
  }
  const system = open(file)
  put(system.store, "/home/new")
  put(system.store, "/tmp/new")
  const { store, disk } = system
  expect(store.sync()).toBe(0)
  while (disk.step()) disk.commit()
  expect(store.sync()).toBe(0)
  expect(left.length).toBeGreaterThan(9)

  let unfinished = 0
  for (const after of left) {
    const next = open(after)
    expect(namesIn(next.store, "/tmp")).toEqual([])
    if (next.disk.index.orphans().length > 0) unfinished++
    expect(next.disk.index.problems()).toEqual([])
    own(next)
    rest(next)
    expect(next.disk.index.orphans()).toEqual([])
    isRight(next)
    expect(statOf(next.store, "/home/shared")).toMatchObject({ nlink: 1, size: 2 * PAGE })
    expect(statOf(next.store, "/home/mine")).toMatchObject({ size: 3 * PAGE })
  }
  expect(unfinished).toBeGreaterThan(0)
})

test("a start with an unfinished folder can be rescued too", () => {
  const file = new WatchedFile(used())
  const middle: MemoryFile[] = []
  file.onFlush = () => void middle.push(file.crashed(() => true))
  const system = open(file)
  // The first one has all of the old folder.
  put(system.store, "/home/new")
  expect(system.store.sync()).toBe(0)
  rest(system)
  for (const after of middle) {
    const { disk } = rescued(after, SIZES)
    expect(disk.index.problems()).toEqual([])
  }
})

/** One commit in the middle is missing, so the log goes on in a new place. All of the old folder was saved before that. */
function withGap(): MemoryFile {
  const file = new Recorder(used())
  const { store } = openAsIs(file)
  const flushes: number[] = []
  for (let i = 0; i < 3; i++) {
    put(store, `/home/late${i}`)
    expect(store.sync()).toBe(0)
    flushes.push(file.steps.length - 2)
  }
  return file.after((step, write) => step !== flushes[1] || !isLog(write))
}
test("after a gap in the log the old folder goes too, wherever the next power cut comes", () => {
  const file = new WatchedFile(withGap())
  const left: MemoryFile[] = []
  file.onFlush = () => {
    for (const keeps of [false, true]) left.push(file.crashed(() => keeps))
  }
  const system = open(file)
  expect(system.disk.volume.hasGap).toBe(true)
  own(system)
  rest(system)
  expect(system.disk.index.orphans()).toEqual([])
  isRight(system)
  for (const after of left.concat(new MemoryFile(file))) {
    const next = open(after)
    own(next)
    rest(next)
    expect(next.disk.index.orphans()).toEqual([])
    expect(namesIn(next.store, "/tmp")).toEqual([])
    expect(namesIn(next.store, "/home").toSorted()).toEqual(["late0", "mine"])
    isRight(next)
    expect(open(after).disk.volume.hasGap).toBe(false)
  }
})

test("a first save that the disk refuses deletes nothing, and the one that it takes does", () => {
  const file = new MemoryFile(used())
  const system = open(file)
  const { disk, store } = system
  const old = disk.index.orphans()
  expect(old.length).toBeGreaterThan(0)
  file.isDiskFull = true
  put(store, "/home/new")
  expect(store.sync()).toBeLessThan(0)
  for (let steps = 0; disk.step(); steps++) expect(steps).toBeLessThan(9)
  expect(disk.index.orphans()).toEqual(old)
  expect(namesIn(store, "/tmp")).toEqual([])
  file.isDiskFull = false
  rest(system)
  expect(disk.index.orphans()).toEqual([])
  expect(isThere(store, "/home/new")).toBe(true)
  isRight(system)
})

// ---- Many files ----

/** More than one step takes, and more than there is room for in the tables. All of them are in the tree on the disk. */
const MANY = 1500
function many(): MemoryFile {
  const file = new MemoryFile()
  const system = openAsIs(file)
  const { store, disk } = system
  disk.checkpointAt = 1
  expect(store.mkdir("/tmp", 0o755)).toBe(0)
  put(store, "/mine")
  for (let i = 0; i < MANY; i++) {
    const folder = `/tmp/${Math.floor(i / 100)}`
    if (i % 100 === 0) expect(store.mkdir(folder, 0o755)).toBe(0)
    put(store, `${folder}/${i}`, i % 2)
    if (i % 50 === 0) expect(store.sync()).toBe(0)
  }
  // The tree begins with the first step, and has what was saved before that.
  expect(store.sync()).toBe(0)
  rest(system)
  // The older one of the two root records follows some commits later. Until then a mount goes by the log.
  disk.checkpointAt = Infinity
  for (let i = 0; i < FLUSHES; i++) {
    expect(store.chmod("/mine", 0o600 + i)).toBe(0)
    rest(system)
  }
  const [newest, older] = readRoots(file)
  expect(newest![R.TREE]).not.toBe(0)
  expect(newest![R.NEXT_FILE]).toBe(disk.index.nextFile)
  expect(leadsToSame(newest!, older!)).toBe(true)
  return new MemoryFile(file)
}
test("old files don't come into the tables, and programs go on between the steps", () => {
  const system = open(many())
  const { store, disk } = system
  own(system)
  let steps = 0
  while (disk.step()) {
    put(store, `/tmp/new${steps++}`)
    if (disk.isGathering) disk.commit()
  }
  expect(steps).toBeGreaterThan(MANY / 256)
  expect(disk.names.brought).toBeLessThan(3)
  expect(namesIn(store, "/tmp").length).toBe(steps)
  rest(system)
  isRight(system)
})

/** Each name takes many words, because the file has one more elsewhere. */
const LINKS = 9000
test("a very large deletion goes into the log in parts, also when nobody saves any more", () => {
  const file = new MemoryFile()
  const before = openAsIs(file)
  expect(before.store.mkdir("/tmp", 0o755)).toBe(0)
  put(before.store, "/mine")
  for (let i = 0; i < LINKS; i++) {
    const folder = `/tmp/${Math.floor(i / 100)}`
    if (i % 100 === 0) expect(before.store.mkdir(folder, 0o755)).toBe(0)
    expect(before.store.link("/mine", `${folder}/${i}`)).toBe(0)
    if (i % 50 === 0) expect(before.store.sync()).toBe(0)
  }
  rest(before)
  const system = open(file)
  const { disk, store } = system
  own(system)
  const { commits } = disk
  while (disk.step());
  expect(disk.commits).toBeGreaterThan(commits)
  expect(statOf(store, "/mine")).toMatchObject({ nlink: 1 })
  rest(system)
  isRight(system)
})

const [OLD_PAGES, CHUNK] = [5000, 100]
function writeLarge(store: Programs, path: string, pages: number): number {
  const handle = store.open(path, NEW, 0o644)
  if (handle < 0) return handle
  const bytes = new Uint8Array(CHUNK * PAGE).fill(7)
  let result = 0
  for (let at = 0; at < pages && result >= 0; at += CHUNK)
    result = store.write(handle, bytes, at * PAGE)
  expect(store.close(handle)).toBe(0)
  return result < 0 ? result : store.sync()
}
test("on a full device the old files make room for whoever waits", () => {
  const file = new MemoryFile()
  const before = openAsIs(file)
  expect(before.store.mkdir("/tmp", 0o755)).toBe(0)
  expect(writeLarge(before.store, "/tmp/large", OLD_PAGES)).toBe(0)
  rest(before)
  file.limit = file.getSize()
  // Half of the old files have to go for it.
  const pages = before.disk.space.free + OLD_PAGES / 2
  const full = new MemoryFile(file)
  full.limit = file.limit
  expect(writeLarge(openAsIs(full).store, "/large", pages)).toBe(-StoreErrno.NOSPC)

  // Nobody has made a step yet.
  const system = open(file)
  const { head, disk } = system
  let refused = 0
  let wasFull = 0
  const { flush } = MemoryFile.prototype
  file.flush = () => {
    flush.call(file)
    if (head[Head.FULL] !== StoreErrno.NOSPC || disk.index.orphans().length === 0) return
    wasFull++
    // Then a call that needs room fails at once. Otherwise it asks.
    if (head[Head.FULL_AT] === head[Head.CHANGES]) refused++
  }
  expect(writeLarge(system.store, "/large", pages)).toBe(0)
  expect(wasFull).toBeGreaterThan(0)
  expect(refused).toBe(0)
  rest(system)
  isRight(system)
})

/** Nothing more fits, not even beside the old files. With a gap, one commit in the middle is missing. */
function fullAtStart(hasGap: boolean): MemoryFile {
  const file = new Recorder()
  const system = openAsIs(file)
  const { store } = system
  expect(store.mkdir("/tmp", 0o755)).toBe(0)
  expect(writeLarge(store, "/tmp/large", OLD_PAGES)).toBe(0)
  rest(system)
  file.limit = file.getSize()
  for (let i = 0; writeLarge(store, `/large${i}`, CHUNK) === 0; i++);
  const flushes: number[] = []
  for (let i = 0; i < 3; i++) {
    expect(store.chmod("/tmp/large", 0o600 + i)).toBe(0)
    expect(store.sync()).toBe(0)
    flushes.push(file.steps.length - 2)
  }
  const full = file.after((step, write) => !hasGap || step !== flushes[1] || !isLog(write))
  full.limit = file.limit
  return full
}
test.each([false, true])(
  "on a device that is full from the start the first call gets room from the old files, after a gap: %p",
  (hasGap) => {
    const file = fullAtStart(hasGap)
    const system = open(file)
    const { head, disk, store } = system
    expect([disk.volume.hasGap, head[Head.FULL]]).toEqual([hasGap, StoreErrno.NOSPC])
    put(store, "/new")
    expect(store.sync()).toBe(0)
    rest(system)
    expect(disk.index.orphans()).toEqual([])
    isRight(system)
    const next = open(file)
    expect(next.disk.volume.hasGap).toBe(false)
    expect(isThere(next.store, "/new")).toBe(true)
    // What the last commit gave up can still wait for some flushes. Then this call asks, and gets it.
    put(next.store, "/next")
    expect(next.store.sync()).toBe(0)
    expect(next.head[Head.FULL]).toBe(0)
    isRight(next)
  },
)

const WAITS = "waits"
class HasToWait extends Error {}
function unlessItWaits(call: () => number): number | typeof WAITS {
  try {
    return call()
  } catch (error) {
    if (error instanceof HasToWait) return WAITS
    throw error
  }
}
test("whoever writes while the room of the old files is on its way waits for it, and is not refused", () => {
  const file = fullAtStart(false)
  const system = open(file)
  // As in a page where nobody has written for a while: from then on nothing is on its way.
  while (system.disk.step());
  // Nobody answers it while the disk Worker is at work. A wait ends its call here.
  const other = beside(system.store)
  other.loader = system.disk.loader
  other.onSync = () => {
    throw new HasToWait()
  }
  const answers: (number | typeof WAITS)[] = []
  const { flush } = MemoryFile.prototype
  file.flush = () => {
    flush.call(file)
    answers.push(unlessItWaits(() => other.mkdir(`/other${answers.length}`, 0o755)))
  }
  put(system.store, "/new")
  expect(answers).toContain(WAITS)
  expect(answers.filter((answer) => answer !== WAITS && answer !== 0)).toEqual([])
  expect(system.head[Head.FULL]).toBe(0)
  rest(system)
  isRight(system)
})

// ---- Damage ----

function damagedAt(from: MemoryFile, block: number): MemoryFile {
  const file = new MemoryFile(from)
  const wrong = from.bytesAt(block * PAGE, PAGE).map((byte) => byte ^ 0x55)
  file.write(wrong, { at: block * PAGE })
  return file
}
/** Each damaged block needs fresh tables, a Worker and a program to open the volume. */
const DAMAGE_HANG_MS = 120_000
test.each([
  ["damaged", damagedAt],
  ["one that the device cannot read", badAt],
] as const)(
  "whichever block is %s, the old folder stops neither the start nor a commit",
  (_, hurt) => {
    const whole = many()
    const outcomes = { closed: 0, right: 0, readOnly: 0 }
    for (let block = 0; block * PAGE < whole.getSize(); block++) {
      if (whole.bytesAt(block * PAGE, PAGE).every((byte) => byte === 0)) continue
      outcomes[outcomeOf(hurt(whole, block))]++
    }
    expect(outcomes.right).toBeGreaterThan(outcomes.closed)
    expect(outcomes.readOnly).toBe(0)
  },
  DAMAGE_HANG_MS,
)
function outcomeOf(file: MemoryFile): "closed" | "right" | "readOnly" {
  let system: System
  try {
    system = open(file)
  } catch {
    // Without anything to give away it does not open either.
    expect(() => namesIn(openAsIs(file).store, "/")).toThrow()
    return "closed"
  }
  const { store, disk } = system
  if (!isThere(store, "/mine")) return "closed"
  expect(statOf(store, "/tmp/0")).toBe(-StoreErrno.NOENT)
  const errors = console.error
  console.error = () => {}
  try {
    if (store.chmod("/", 0o755) !== 0 || store.sync() !== 0) return "readOnly"
    while (disk.step()) if (disk.isGathering) disk.commit()
    return store.sync() === 0 ? "right" : "readOnly"
  } finally {
    console.error = errors
  }
}
