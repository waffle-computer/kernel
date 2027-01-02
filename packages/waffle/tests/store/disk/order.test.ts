import { afterAll, expect, test } from "bun:test"
import { check } from "../../kernel/audit/store.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { FileType, Errno, newStat, OpenFlag } from "../../../kernel/tables/files.ts"
import { Head, LAST_FILE, LossState, PAGE } from "../../../kernel/tables/store.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { HandleLost } from "../../../store/disk/disk-file.ts"
import { forgetLoss, lostSince } from "../../../store/disk/disk-hold.ts"
import { readVolume } from "../../../store/disk/volume.ts"
import { rescueLater } from "../../../store/disk/rescue.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { leadsToSame, R, readRoot, readRoots } from "../../../store/disk/root.ts"
import { SEGMENT, SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { MemoryFile, SECTOR } from "../memory-file.ts"
import { mounted, type Mounted } from "../mounted.ts"
import { isContents, isLog, isRoot, Recorder, type Write } from "../recorder.ts"
import { reopens } from "./reopens.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { newWorker, tablesFor, WORKER } from "../../kernel/world.ts"
import { Programs } from "../programs.ts"
import { diskSide } from "../../kernel/disk-side.ts"
import { expectSync, putPages as put } from "./checked.ts"

await chooseForFile(afterAll)

/** What a mount finds when flushes that had returned did not reach the disk, or not in their order. */

const SIZES = { inodes: 512, pages: 256 }
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const reopen = reopens(SIZES)
const volume = (file: MemoryFile): Mounted => mounted(file, SIZES)
function save(store: Programs, path: string, value: number): void {
  put(store, path, value)
  expectSync(store)
}
/** What the page of a file is filled with, or the error. */
function look(store: Programs, path: string): number {
  const h = store.open(path, OpenFlag.READ, 0)
  if (h < 0) return h
  const into = new Uint8Array(PAGE)
  const n = store.read(h, into, 0)
  store.close(h)
  if (n < 0) return n
  expect([n, into.every((byte) => byte === into[0])]).toEqual([PAGE, true])
  return into[0]!
}
const lookAll = (store: Programs, count: number): number[] =>
  Array.from({ length: count }, (_, i) => look(store, `/f${i + 1}`))
/** The commits after a gap by themselves, or undefined when there are none. */
function laterIn(file: MemoryFile): Programs | undefined {
  const at = kernelLayout({ pages: SIZES.pages, rows: SIZES.inodes, processes: 32 })
  const memory = tablesFor(at)
  const rescued = rescueLater(memory, at, file, diskSide(memory, at).make)
  if (!rescued) return undefined
  return new Programs(newWorker(memory, at, WORKER, []), rescued.disk)
}
const allRight = ({ store, disk }: Mounted): void =>
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])
const copyOf = (file: MemoryFile): MemoryFile => file.crashed(() => true)

interface Commits {
  readonly file: Recorder
  /** Which flush brought a commit. */
  readonly flushOf: readonly number[]
  readonly times: readonly number[]
}
/** Commits with one new file `/fN` full of `N` each. */
function commits(count: number): Commits {
  const file = new Recorder()
  const { store } = volume(file)
  const flushOf = [0]
  const times = [0]
  for (let i = 1; i <= count; i++) {
    save(store, `/f${i}`, i)
    expect(look(reopen(readVolume(file.crashed(() => false))).store, `/f${i}`)).toBe(i)
    flushOf.push(file.steps.length - 2)
    times.push(Date.now())
    while (Date.now() === times[i]);
  }
  return { file, flushOf, times }
}
const sixCommits = (): Commits => commits(6)

test("a commit in the middle that is missing costs what came after it, and the page is told since when", () => {
  const { file, flushOf, times } = sixCommits()
  for (let missing = 1; missing <= 5; missing++) {
    const opened = volume(file.after((step, write) => step !== flushOf[missing] || !isLog(write)))
    const { store, disk } = opened
    expect(lookAll(store, 6)).toEqual(
      [1, 2, 3, 4, 5, 6].map((i) => (i < missing ? i : -Errno.NOENT)),
    )
    expect([disk.loss?.place.group, disk.loss?.seen]).toEqual([missing - 1, 6])
    const since = lostSince(store.w)!
    if (missing > 1)
      expect([since > times[missing - 2]!, since <= times[missing - 1]!]).toEqual([true, true])
    allRight(opened)
  }
})

test("contents of a commit in the middle that are missing cost only that file", () => {
  const { file, flushOf } = sixCommits()
  for (let missing = 1; missing <= 5; missing++) {
    const { store } = volume(
      file.after((step, write) => step !== flushOf[missing] || !isContents(write)),
    )
    expect(lookAll(store, 6)).toEqual(
      [1, 2, 3, 4, 5, 6].map((i) => (i === missing ? -Errno.IO : i)),
    )
  }
})

test("without the last commit, or its contents, the volume is as after the one before", () => {
  const { file, flushOf } = sixCommits()
  for (const isMissing of [isLog, isContents, () => true]) {
    const { store, disk } = volume(
      file.after((step, write) => step !== flushOf[6] || !isMissing(write)),
    )
    expect(lookAll(store, 6)).toEqual([1, 2, 3, 4, 5, -Errno.NOENT])
    // Nobody can say whether that one was ever flushed.
    expect(disk.loss).toBeUndefined()
  }
})

test("a new volume whose first root records are both missing opens empty, and says that all is gone", () => {
  const { file } = commits(APART)
  for (const isMissing of [
    isRoot,
    (write: Write) => isRoot(write) || isLog(write),
    (write: Write) => isRoot(write) || isContents(write),
  ]) {
    const left = file.after((_, write) => !isMissing(write))
    const first = volume(left)
    expect(lookAll(first.store, APART)).toEqual(Array(APART).fill(-Errno.NOENT))
    expect(lostSince(first.store.w)).toBe(0)
    for (let i = 0; i < 9; i++) save(first.store, `/g${i % 4}`, i)
    allRight(first)
    const second = volume(left)
    expect([
      look(second.store, "/g0"),
      look(second.store, "/f1"),
      lostSince(second.store.w),
    ]).toEqual([8, -Errno.NOENT, 0])
    allRight(second)
  }
  expect(lostSince(volume(new MemoryFile()).store.w)).toBeUndefined()
  // Something else that is not ours stays as it is.
  const other = new MemoryFile()
  other.write(new TextEncoder().encode("a letter."), { at: 3 * PAGE })
  expect(() => volume(other)).toThrow("not a volume")
  other.write(new TextEncoder().encode("a letter"), { at: 0 })
  other.truncate(SEGMENT)
  expect(() => volume(other)).toThrow("not a volume")
})

test("a new volume that has lost its length with its root records opens empty, wherever its file ends now", () => {
  const { file } = commits(APART)
  for (const { at, bytes } of file.steps.flat().filter((write) => !isRoot(write)))
    for (const length of [SECTOR, bytes.length]) {
      const left = new MemoryFile()
      left.truncate(at + length)
      left.write(bytes.subarray(0, length), { at })
      left.flush()
      const first = volume(left)
      expect([at, lookAll(first.store, APART), lostSince(first.store.w)]).toEqual([
        at,
        Array(APART).fill(-Errno.NOENT),
        0,
      ])
      save(first.store, "/g", 7)
      allRight(first)
      expect(look(volume(left).store, "/g")).toBe(7)
    }
})

/** One file full of ones, and a sync after every `each` pages. They all have to fit into memory until then. */
function largeFile(file: MemoryFile, pages: number, each: number): Mounted {
  const volume = mounted(file, { ...SIZES, pages: 1024 })
  const { store } = volume
  const h = store.open("/large", NEW, 0o644)
  for (let page = 0; page < pages; page += each) {
    const bytes = new Uint8Array(Math.min(each, pages - page) * PAGE).fill(1)
    expect(store.write(h, bytes, page * PAGE)).toBe(bytes.length)
    expectSync(store)
  }
  store.close(h)
  return volume
}

test("a new volume says that all is gone, wherever in the file the rest of its first save lies", () => {
  for (const pages of [200, 300, 600]) {
    const file = new Recorder()
    largeFile(file, pages, pages)
    const writes = file.steps.flat().filter((write) => !isRoot(write))
    const last = Math.max(...writes.map(({ at }) => at))
    if (pages > 2 * SEGMENT_BLOCKS) expect(last).toBeGreaterThan(2 * SEGMENT)
    for (const only of writes) {
      const { store } = volume(file.after((_, { at }) => at === only.at))
      expect([only.at, look(store, "/large"), lostSince(store.w)]).toEqual([
        only.at,
        -Errno.NOENT,
        0,
      ])
    }
    expect(lostSince(volume(file.after(() => false)).store.w)).toBeUndefined()
  }
})

test("a large volume whose root records are gone is refused without reading it from end to end", () => {
  const file = new MemoryFile()
  const { store, disk } = largeFile(file, 40 * SEGMENT_BLOCKS, 200)
  // The log goes on behind the contents, and others take the segment that it began in.
  for (let i = 0; i < SEGMENT_BLOCKS; i++) save(store, "/f", 1 + (i % 7))
  disk.checkpointAt = 0
  for (let i = 0; i < 2 * APART; i++) {
    while (disk.step());
    save(store, "/f", 1)
  }
  const h = store.open("/more", NEW, 0o644)
  const more = new Uint8Array(3 * SEGMENT).fill(1)
  expect(store.write(h, more, 0)).toBe(more.length)
  expectSync(store)
  const left = copyOf(file)
  left.write(new Uint8Array(2 * PAGE), { at: 0 })
  let bytes = 0
  const read = left.read.bind(left)
  left.read = (into, options) => {
    bytes += into.length
    return read(into, options)
  }
  expect(() => volume(left)).toThrow("both root records are gone")
  expect(bytes).toBeLessThan(2 * SEGMENT)
})

type Arrives = (write: Write) => boolean
/** How a flush can have arrived: whole, not at all, or without its root records. Each way leaves another disk. */
function waysOf(writes: readonly Write[]): readonly Arrives[] {
  const ways: Arrives[] = [() => true, () => false]
  if (writes.some(isRoot) && !writes.every(isRoot)) ways.push((write) => !isRoot(write))
  return ways
}
/** Every choice of one way for each of these flushes. */
const choicesOf = (flushes: readonly (readonly Write[])[]): readonly (readonly Arrives[])[] =>
  flushes.reduce<readonly (readonly Arrives[])[]>(
    (cuts, writes) => cuts.flatMap((cut) => waysOf(writes).map((way) => cut.concat(way))),
    [[]],
  )

test("a volume opens after every power cut that undoes some of the last flushes, however young it is", () => {
  for (let count = 0; count <= 2 * APART; count++) {
    const { file, flushOf } = commits(count)
    const flushes = file.steps.length - 1
    const unsure = Math.max(0, flushes - APART)
    const sure = flushOf.filter((step) => step > 0 && step < unsure).length
    const wanted = Array.from({ length: sure }, (_, i) => i + 1)
    for (const cut of choicesOf(file.steps.slice(unsure, flushes))) {
      const left = file.after(
        (step, write) => step < unsure || (cut[step - unsure]?.(write) ?? false),
      )
      // The same tables each time: a Wasm memory for each of so many mounts takes longer than all the rest.
      expect(lookAll(reopen(readVolume(left)).store, sure)).toEqual(wanted)
    }
  }
})

test("a volume that is older than any power cut could undo stays as it is when both root records are gone", () => {
  const old = new MemoryFile()
  const { store, disk } = volume(old)
  for (let i = 1; i <= 40; i++) {
    save(store, `/f${i % 7}`, i)
    disk.checkpointAt = i % 5 === 0 ? 0 : 1 << 30
    while (disk.step());
  }
  const young = commits(APART + 1).file
  // Without the records, and without anything in their segment, which has contents too.
  for (const file of [old, young])
    for (const blank of [2 * PAGE, SEGMENT]) {
      const left = copyOf(file)
      left.write(new Uint8Array(blank), { at: 0 })
      const before = left.data.slice()
      expect(() => volume(left)).toThrow("both root records are gone")
      expect(left.data).toEqual(before)
    }
})

test("a root record that is ahead of the log opens the volume, and says that something is missing", () => {
  const { file, flushOf } = sixCommits()
  // The next owner writes a record with its first commit. It says that all before that is saved.
  const second = new Recorder(copyOf(file))
  save(volume(second).store, "/g", 7)
  const left = second.after((_, write) => isRoot(write))
  expect(lookAll(volume(left).store, 6)).toEqual([1, 2, 3, 4, 5, 6])
  const last = file.steps[flushOf[6]!]!.find(isLog)!
  left.data.fill(0, last.at, last.at + PAGE)
  const { store, disk } = volume(left)
  expect(lookAll(store, 6)).toEqual([1, 2, 3, 4, 5, -Errno.NOENT])
  expect([disk.loss?.place.group, disk.loss?.seen]).toEqual([5, 6])
})

test("after a gap the volume goes on, no later mount finds it again, and the commits behind it are kept until a person has decided", () => {
  const { file, flushOf } = sixCommits()
  let left = file.after((step, write) => step !== flushOf[3] || !isLog(write))
  const later = (): number[] | undefined => {
    const store = laterIn(left)
    return store && lookAll(store, 6)
  }
  const kept = [-Errno.NOENT, -Errno.NOENT, -Errno.NOENT, 4, 5, 6]
  expect(later()).toEqual(kept)
  let since: number | undefined
  for (let mounts = 0; mounts < 4; mounts++) {
    const opened = volume(left)
    since ??= lostSince(opened.store.w)
    expect(lostSince(opened.store.w)).toBe(since)
    // Every block that is free gets something else.
    for (let i = 0; i < 40; i++) save(opened.store, `/g${i % 30}`, 100 + ((mounts * 40 + i) % 100))
    opened.disk.checkpointAt = 0
    while (opened.disk.step());
    opened.disk.checkpointAt = 1 << 30
    save(opened.store, "/last", mounts + 1)
    expect(look(reopen(readVolume(left.crashed(() => false))).store, "/last")).toBe(mounts + 1)
    expect(lookAll(opened.store, 6)).toEqual([1, 2].concat(Array(4).fill(-Errno.NOENT)))
    allRight(opened)
    left = copyOf(left)
    expect(look(volume(left).store, "/last")).toBe(mounts + 1)
    expect(later()).toEqual(kept)
  }
  const { store, disk } = volume(left)
  const before = disk.space.contents
  forgetLoss(store.w)
  expect(store.w[Head.LOSS]).toBe(LossState.SEEN)
  disk.forgetLoss()
  expect(before - disk.space.contents).toBe(3)
  expect(lostSince(store.w)).toBeUndefined()
  for (let i = 0; i < 3 * APART; i++) save(store, "/last", 50 + i)
  allRight({ store, disk })
  expect(lostSince(volume(left).store.w)).toBeUndefined()
  expect(later()).toBeUndefined()
})

test("a power cut at any moment of the new beginning after a gap leads to the old state or the new one", () => {
  const { file, flushOf } = sixCommits()
  const second = new Recorder(file.after((step, write) => step !== flushOf[3] || !isLog(write)))
  const { store } = volume(second)
  save(store, "/g", 7)
  const flushes = second.steps.length - 1
  save(store, "/h", 8)
  const seen = new Set<string>()
  for (let whole = 0; whole <= flushes; whole++) {
    for (const mix of [
      () => false,
      () => true,
      isRoot,
      isLog,
      isContents,
      (write: Write) => !isRoot(write),
      (write: Write) => !isLog(write),
    ]) {
      const opened = volume(
        second.after((step, write) => step < whole || (step === whole && mix(write))),
      )
      expect(lookAll(opened.store, 6)).toEqual([1, 2].concat(Array(4).fill(-Errno.NOENT)))
      expect(lostSince(opened.store.w)).toBeDefined()
      seen.add(`${whole === flushes} ${look(opened.store, "/g")}`)
      allRight(opened)
    }
  }
  // The new state can be there before the flush has returned, and has to be there after it.
  expect(Array.from(seen).toSorted()).toEqual([`false ${-Errno.NOENT}`, "false 7", "true 7"])
})

test("a new beginning that did not arrive leaves nothing that a second one could take for its own", () => {
  const { file, flushOf } = sixCommits()
  const first = new Recorder(file.after((step, write) => step !== flushOf[3] || !isLog(write)))
  const { store } = volume(first)
  for (let i = 0; i < 3; i++) save(store, "/x", 10 + i)
  // Its log is there, and nothing leads to it. The second one takes the same segment.
  const second = new Recorder(first.after((_, write) => !isRoot(write)))
  save(volume(second).store, "/y", 20)
  const last = second.steps.length - 2
  const { index } = volume(second.start).disk
  for (const hasLog of [true, false]) {
    const opened = volume(second.after((step, write) => step !== last || hasLog || !isLog(write)))
    expect([look(opened.store, "/f2"), look(opened.store, "/x"), look(opened.store, "/y")]).toEqual(
      [2, -Errno.NOENT, hasLog ? 20 : -Errno.NOENT],
    )
    expect([
      opened.disk.loss?.place.group,
      opened.disk.loss?.seen,
      opened.disk.loss?.later.groups.length,
    ]).toEqual([2, 6, 3])
    allRight(opened)
    // The log after the new tree says neither of these. Only the root record does.
    if (hasLog) continue
    expect([opened.disk.index.latest, opened.disk.index.nextFile]).toEqual([
      index.latest,
      index.nextFile,
    ])
  }
})

test("when only the record that tells of a gap has arrived, the next mount does not go on in the gap", () => {
  const { file } = sixCommits()
  const second = new Recorder(copyOf(file))
  save(volume(second).store, "/g", 7)
  // The record says that six commits were saved, and the last one is missing. Nothing else tells of it.
  const ahead = second.after((_, write) => isRoot(write))
  ahead.data.fill(0, SEGMENT + 5 * PAGE, SEGMENT + 6 * PAGE)
  const third = new Recorder(ahead)
  const first = volume(third)
  expect([first.disk.loss?.place.group, first.disk.loss?.seen]).toEqual([5, 6])
  save(first.store, "/x", 10)
  // Some flushes have the last commit and the last record once more, and the next one the mark of the new owner with the note.
  const isNote = (write: Write): boolean =>
    isRoot(write) && new Int32Array(write.bytes.buffer)[R.LOST_SEEN] !== 0
  const noted = third.steps.findIndex((writes) => writes.some(isNote))
  // As many of them are missing as can be. The first one brought only what was there before.
  const left = third.after(
    (step, write) => step < noted - APART || (step === noted && isNote(write)),
  )
  expect(readRoot(left)![R.LOST_SEEN]).toBe(6)
  // Not the last one that is left: that would hide the gap.
  expect(readRoot(left)![R.LOG_SAVED]).toBe(6)
  for (let i = 1; i <= 3; i++) {
    const { store, disk } = volume(left)
    expect([disk.loss?.place.group, disk.loss?.seen]).toEqual([5, 6])
    save(store, `/y${i}`, i)
    expect(disk.log.group).toBeGreaterThan(1000)
    expect(laterIn(left)).toBeUndefined()
  }
  expect(["/f5", "/f6", "/x", "/y1", "/y3"].map((path) => look(volume(left).store, path))).toEqual([
    5,
    -Errno.NOENT,
    -Errno.NOENT,
    1,
    3,
  ])
})

/** A volume with a note that nobody has seen, and then a second gap, of which only a root record tells. */
function secondGap(): Recorder {
  const lost = new Recorder()
  save(volume(lost).store, "/z", 1)
  const file = new Recorder(lost.after((_, write) => isContents(write)))
  const { store, disk } = volume(file)
  save(store, "/a", 1)
  for (let i = 0; i < 12; i++) save(store, "/x", 10 + i)
  // The next tab writes the last commit once more. A little later, its root record says that this commit was saved.
  const again = file.steps.length - 1
  save(volume(file).store, "/x", 30)
  const tells = (write: Write): boolean =>
    isRoot(write) && new Int32Array(write.bytes.buffer)[R.LOG_SAVED] === disk.log.group
  const first = file.steps.findIndex((writes) => writes.some(tells))
  // The commit is missing in both places. Of the next tab only that record is there.
  return new Recorder(
    file.after((step, write) => step < again - 1 || (step === first && tells(write))),
  )
}

test.each(["saves nothing", "asks for a sync"])(
  "a second gap is still one for the next tab when the one that found it %s",
  (what) => {
    const file = secondGap()
    const { store, disk } = volume(file)
    expect(disk.volume.hasGap).toBe(true)
    if (what === "asks for a sync") expectSync(store)
    else disk.save()
    expect(volume(file).disk.volume.hasGap).toBe(true)
  },
)

test("a gap that only the newest root record tells of is still one when the first new record is cut in half", () => {
  const file = secondGap()
  const { store, disk } = volume(file)
  expect(disk.volume.hasGap).toBe(true)
  let isCut = false
  file.write = (bytes, options) => {
    const old = file.bytesAt(options.at, bytes.length)
    const isNew = isRoot({ at: options.at, bytes }) && bytes.some((byte, i) => byte !== old[i])
    if (isCut || !isNew) return Recorder.prototype.write.call(file, bytes, options)
    isCut = true
    Recorder.prototype.write.call(file, bytes.subarray(0, bytes.length / 2), options)
    throw new HandleLost("the tab has ended")
  }
  put(store, "/c", 5)
  expectSync(store)
  file.write = Recorder.prototype.write
  expect(isCut).toBe(true)
  expect(volume(file).disk.volume.hasGap).toBe(true)
})

test("after a second gap, a commit that never finished does not count, although a tab that ended early was there before it", () => {
  const file = secondGap()
  const first = volume(file)
  expect(first.disk.volume.hasGap).toBe(true)
  let flushes = 0
  file.flush = () => {
    if (++flushes === 2) throw new HandleLost("the tab has ended")
    Recorder.prototype.flush.call(file)
  }
  put(first.store, "/c", 5)
  expectSync(first.store)
  expect(flushes).toBe(2)
  file.flush = Recorder.prototype.flush
  const { store } = volume(file)
  expect(look(store, "/a")).toBe(1)
  save(store, "/a", 2)
  // The power goes in the flush of that commit. Of the commit only the log is there, and of the few flushes before it nothing.
  const last = file.steps.length - 2
  const after = file.after((step, write) => step < last - 4 || (step === last && isLog(write)))
  expect(look(volume(after).store, "/a")).toBe(1)
})

test.each([1, 2, 3, 4, 5, 6])(
  "a new volume opens after a power cut, also when its first tab ended in its flush %i",
  (ended) => {
    const file = new Recorder()
    let flushes = 0
    file.flush = () => {
      if (++flushes === ended) throw new HandleLost("the tab has ended")
      Recorder.prototype.flush.call(file)
    }
    const first = volume(file)
    for (let i = 1; flushes < ended; i++) {
      put(first.store, `/a${i}`, i)
      expectSync(first.store)
    }
    file.flush = Recorder.prototype.flush
    const { store, disk } = volume(file)
    disk.checkpointAt = 0
    // Each save goes on with the tree on disk, so that the root record leads there as soon as it may.
    for (let i = 1; disk.checkpoints < 2; i++) {
      save(store, `/f${i}`, i)
      while (disk.step());
    }
    // In each flush the power goes. Of it only the root record is there, and the flushes before it can be missing.
    for (let last = 0; last < file.steps.length - 1; last++) {
      const after = file.after(
        (step, write) => step < last - APART || (step === last && isRoot(write)),
      )
      allRight(volume(after))
    }
  },
)

test("commits behind a gap are found also when the segment before them has nothing but the way there", () => {
  const file = new Recorder()
  const { store, disk } = volume(file)
  while (disk.log.place.at !== SEGMENT - PAGE) save(store, "/f1", 1)
  save(store, "/f2", 2)
  const missing = file.steps.length - 2
  save(store, "/f3", 3)
  let left = file.after((step) => step !== missing)
  for (let mounts = 0; mounts < 3; mounts++) {
    const opened = volume(left)
    expect(opened.disk.loss?.later.groups.length).toBe(1)
    for (let i = 0; i < 300; i++) save(opened.store, "/g", i % 251)
    allRight(opened)
    left = copyOf(left)
    expect(look(laterIn(left)!, "/f3")).toBe(3)
  }
}, 60_000)

const covers = ({ at, bytes }: Write, block: number): boolean =>
  at <= block * PAGE && at + bytes.length > block * PAGE
/** Write the same few files until one of them has got this block, which nothing has in use. */
function writeUntilTaken(file: Recorder, store: Programs, block: number): void {
  const from = file.steps.length - 1
  for (
    let i = 0;
    !file.steps
      .slice(from)
      .flat()
      .some((write) => covers(write, block));
    i++
  ) {
    expect(i).toBeLessThan(3000)
    save(store, `/c${i % 8}`, 9)
  }
}

/**
 * Each run of flushes from number `first` on that can be missing when the power goes during flush `end`. What goes with
 * that one can be there already, while all of the last few that had returned are missing.
 */
function* runsOfMissing(
  first: number,
  steps: number,
): Generator<{ end: number; from: number; to: number }> {
  for (let end = first; end < steps; end++) {
    for (let from = Math.max(first, end - APART); from <= end; from++)
      for (let to = from; to <= end; to++) yield { end, from, to }
  }
}
/** A commit with so many KiB of log. What a link says is in there. */
function saveLinks(store: Programs, name: string, kib: number): void {
  for (let i = 0; i < kib / 4; i++) expect(store.symlink("x".repeat(4000), `/${name}-${i}`)).toBe(0)
  expectSync(store)
}

// They start somewhere in one segment, and only the one after the next has its name from nothing but them.
test.each([[[2300]], [[1100, 1100]], [[750, 750, 750]]])(
  "commits that go through a whole segment of the log and are missing do not hide those after them: %j KiB",
  (sizes) => {
    const file = new Recorder()
    // A kernel has two directory slots per inode. Long links need 65,536 slots here.
    const large = { inodes: 32_768, pages: 256 }
    const { store, disk } = mounted(file, large)
    const mountCut = reopens(large)
    for (let i = 0; i <= APART; i++) save(store, `/before${i}`, 1)
    const first = file.steps.length - 1
    for (const [i, kib] of sizes.entries()) saveLinks(store, `links${i}`, kib)
    for (let i = 0; i < APART; i++) save(store, `/after${i}`, 1)
    expect(disk.checkpoints).toBe(0)
    const commits = file.steps.flatMap((writes, step) => (writes.some(isLog) ? step : []))
    let count = 0
    for (const { end, from, to } of runsOfMissing(first, file.steps.length - 1)) {
      const isMissing = (step: number): boolean => step >= from && step <= to
      if (!commits.some(isMissing) || !commits.some((step) => step > to && step <= end)) continue
      const { disk } = mountCut(readVolume(file.after((step) => step <= end && !isMissing(step))))
      expect([end, from, to, disk.loss !== undefined]).toEqual([end, from, to, true])
      count++
    }
    expect(count).toBeGreaterThan(APART)
  },
)

test("a block that the missing commit gave up and a later one took is an error for the old file, never wrong bytes", () => {
  const file = new Recorder()
  const { store } = volume(file)
  save(store, "/a", 1)
  save(store, "/b", 2)
  save(store, "/a", 3)
  const missing = file.steps.length - 2
  const old = file.steps.flat().find((write) => isContents(write) && write.bytes[0] === 1)!
  writeUntilTaken(file, store, old.at / PAGE)
  const left = file.after((step) => step !== missing)
  const opened = volume(left)
  expect([look(opened.store, "/a"), look(opened.store, "/b"), look(opened.store, "/c0")]).toEqual([
    -Errno.IO,
    2,
    -Errno.NOENT,
  ])
  allRight(opened)
  save(opened.store, "/a", 4)
  allRight(opened)
  // The old file has given the block up. It still belongs to the later commit, and nobody else gets it.
  for (let i = 0; i < 600; i++) save(opened.store, `/g${i % 8}`, 5)
  allRight(opened)
  const later = laterIn(left)!
  expect(Array.from({ length: 8 }, (_, i) => look(later, `/c${i}`))).toEqual(Array(8).fill(9))
  expect([look(volume(left).store, "/a"), look(later, "/a")]).toEqual([4, -Errno.NOENT])
  opened.disk.forgetLoss()
  allRight(opened)
})

/** Many files, then a new tree, then so many commits. Tells which flush brought the last change of them all, and which the tree. */
function withNewTree(
  commits: number,
  files = 200,
): { file: Recorder; changed: number; tree: number; state: number[] } {
  const file = new Recorder()
  const { store, disk } = volume(file)
  const write = (): void => {
    disk.checkpointAt = 0
    const { checkpoints } = disk
    while (disk.checkpoints === checkpoints) if (!disk.step()) save(store, "/f1", 1)
    disk.checkpointAt = 1 << 30
  }
  for (let i = 1; i <= files; i++) put(store, `/f${i}`, i % 251)
  expectSync(store)
  write()
  for (let i = 0; i < 3 * APART; i++) save(store, "/f1", 1)
  for (let i = 1; i <= files; i += 2) put(store, `/f${i}`, (i + 7) % 251)
  expectSync(store)
  const changed = file.steps.length - 2
  write()
  const tree = file.steps.length - 2
  for (let i = 0; i < commits; i++) save(store, "/f2", 60 + i)
  return { file, changed, tree, state: lookAll(store, files) }
}

test("when a new tree is missing although the root record names it, the old one leads to the same state", () => {
  const { file, tree, state } = withNewTree(APART)
  const arrived = file.after(() => true)
  const [newest, older] = readRoots(arrived)
  expect(newest![R.TREE]).not.toBe(older![R.TREE])
  for (let lost = 0; lost < 3; lost++) {
    const opened = volume(
      file.after(
        (step, write) => step !== tree || (lost > 0 && write.at % (3 * PAGE) !== lost * PAGE),
      ),
    )
    expect(lookAll(opened.store, state.length)).toEqual(state)
    expect(opened.disk.loss).toBeUndefined()
    allRight(opened)
    save(opened.store, "/f3", 99)
    allRight(opened)
  }
})

/** 200 files and a tree with them that no root record names yet. */
function withUnnamedTree(): Mounted & { file: MemoryFile } {
  const file = new MemoryFile()
  const { store, disk } = volume(file)
  for (let i = 1; i <= 200; i++) put(store, `/f${i}`, i)
  expectSync(store)
  disk.checkpointAt = 0
  while (disk.checkpoints === 0) disk.step()
  disk.checkpointAt = 1 << 30
  return { file, store, disk }
}
const leadToSame = (file: MemoryFile): boolean => {
  const [newest, older] = readRoots(file)
  return leadsToSame(newest!, older!)
}

test("the second root record waits for more flushes than can be missing, also when a commit needs new room or the open file has ended", () => {
  const large = new Uint8Array(200 * PAGE).fill(7)
  for (const endsAfter of [0, 1, 2, 3, 4]) {
    const { file, store, disk } = withUnnamedTree()
    const { flushes } = file
    let commits = 0
    do {
      const h = store.open("/large", NEW, 0o644)
      expect(store.write(h, large.fill(++commits), 0)).toBe(large.length)
      store.close(h)
      expectSync(store)
      if (commits === endsAfter) expect(disk.isStillMine()).toBe(true)
    } while (!leadToSame(file))
    expect(file.flushes - flushes).toBeGreaterThan(APART)
    expect(file.flushes - flushes).toBeLessThanOrEqual(2 * APART + 1)
    allRight({ store, disk })
  }
})

/** Save a few files again and again, with a new tree whenever that is possible. */
function busyWithTrees(start?: MemoryFile): Recorder {
  const file = new Recorder(start)
  const { store, disk } = volume(file)
  disk.checkpointAt = 0
  for (let i = 1; i <= 8; i++) {
    save(store, `/f${1 + (i % 3)}`, i)
    while (disk.step());
  }
  return file
}
/** The disk after a power cut at every flush, with each choice of the last ones that did not arrive. Each only once. */
function* cutsOf(file: Recorder): Generator<MemoryFile> {
  const seen = new Set<string>()
  for (let last = 0; last < file.steps.length; last++) {
    for (let missing = 0; missing < 1 << (APART + 1); missing++) {
      if (missing >> (last + 1) !== 0) break
      const arrives = (step: number): boolean =>
        step <= last && (missing & (1 << (last - step))) === 0
      const arrived = file.steps.flatMap((writes, i) => (writes.length > 0 && arrives(i) ? i : []))
      if (seen.has(arrived.join())) continue
      seen.add(arrived.join())
      yield file.after(arrives)
    }
  }
}

test("a volume opens whichever of the last flushes are missing, a new one too, and one that has gone on after that", () => {
  const starts: (MemoryFile | undefined)[] = [undefined]
  const kinds = new Set<string>()
  for (const start of starts) {
    for (const left of cutsOf(busyWithTrees(start))) {
      const roots = readRoots(left)
      const opened = reopen(readVolume(left))
      for (const value of lookAll(opened.store, 3))
        expect([1, 2, 3, 4, 5, 6, 7, 8, -Errno.IO, -Errno.NOENT]).toContain(value)
      allRight(opened)
      // Go on from one of each kind.
      const kind = [
        roots.length,
        roots.length > 1 && leadsToSame(roots[0]!, roots[1]!),
        opened.disk.loss === undefined,
      ].join(" ")
      if (starts.length > 6 || kinds.has(kind)) continue
      kinds.add(kind)
      starts.push(copyOf(left))
    }
  }
  expect(starts.length).toBeGreaterThan(5)
}, 60_000)

test.each([0, 1, 2, 3])(
  "a volume that went on with the older record opens whichever of the last flushes are missing, with %i flushes before its second commit",
  (flushes) => {
    const { file, store } = withUnnamedTree()
    save(store, "/f1", 1)
    const next = new Recorder(copyOf(file))
    const [newest, older] = readRoots(next)
    expect(leadsToSame(newest!, older!)).toBe(false)
    const { store: goesOn, disk } = volume(next)
    disk.checkpointAt = 0
    for (let i = 1; i <= 8; i++) {
      save(goesOn, `/g${i % 3}`, i)
      while (disk.step());
      // Every time the file is open again, the last commit is written and flushed once more.
      for (let again = 0; i === 1 && again < flushes; again++) {
        expect(disk.isStillMine()).toBe(true)
        expectSync(goesOn)
      }
    }
    // The blocks of the tree that it passed over have something else by now, and a new tree has its name in a record.
    expect(disk.checkpoints).toBeGreaterThan(0)
    for (const left of cutsOf(next)) {
      const opened = reopen(readVolume(left))
      expect(lookAll(opened.store, 200)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1))
    }
  },
  60_000,
)

test("a file that is as short as it can be is no reason to give the old tree up", () => {
  const { file, store } = withUnnamedTree()
  const before = readRoot(file)![R.TREE]!
  save(store, "/f1", 1)
  expect(readRoot(file)![R.TREE]).not.toBe(before)
  const left = copyOf(file)
  left.truncate(Math.ceil(left.data.findLastIndex((byte) => byte !== 0) / SEGMENT) * SEGMENT)
  save(volume(left).store, "/f1", 1)
  expect(readRoots(left).map((root) => root[R.TREE])).toEqual([before, before])
})

test("a newer root record that a mount has passed over is no use any more when commits have taken the blocks of its tree", () => {
  const { file, store } = withUnnamedTree()
  save(store, "/f1", 1)
  const [newest, older] = readRoots(file)
  expect(leadsToSame(newest!, older!)).toBe(false)
  const next = new Recorder(copyOf(file))
  const opened = volume(next)
  // Both ways are whole, so it goes on with the older record.
  writeUntilTaken(next, opened.store, newest![R.MAP]!)
  const taken = next.steps.length - 2
  save(opened.store, "/f2", 90)
  save(opened.store, "/f3", 91)
  const missing = next.steps.length - 3
  // The newer record is still there, and so is its tree, as only the log has arrived. But that uses a block of the tree.
  const left = volume(next.after((step, write) => isLog(write) && step !== missing))
  expect(taken).toBeLessThan(missing)
  expect(left.disk.loss).toBeDefined()
  expect(lookAll(left.store, 200).slice(3)).toEqual(Array.from({ length: 197 }, (_, i) => i + 4))
  allRight(left)
  save(left.store, "/f2", 92)
  allRight(left)
})

test("nothing that the old tree needs is written over as long as one of the last flushes can be missing", () => {
  for (let commits = 0; commits <= 3 * APART; commits++) {
    const { file, changed, state } = withNewTree(commits)
    const flushes = file.steps.length - 1
    for (let first = Math.max(0, flushes - APART); first < flushes; first++) {
      // The one is missing, and so are the records in all after it.
      const { store, disk } = volume(
        file.after((step, write) => step !== first && (step < first || !isRoot(write))),
      )
      const found = lookAll(store, state.length)
      // Without the change of them all, they are as they were before. Two of the files change all the time.
      const want = first <= changed ? state.map((_, i) => (i + 1) % 251) : state
      for (let i = 2; i < state.length; i++) expect([want[i]!, -Errno.IO]).toContain(found[i]!)
      expect(found.filter((value) => value === -Errno.IO).length).toBeLessThanOrEqual(APART)
      expect(disk.loss === undefined || disk.loss.seen > disk.loss.place.group).toBe(true)
    }
  }
})

test("a node of the old tree that a later commit wrote over is an error for the names in it, never wrong names", () => {
  const file = new Recorder()
  const { store, disk } = volume(file)
  save(store, "/f1", 1)
  for (const name of ["/a", "/b"]) {
    expect(store.mkdir(name, 0o755)).toBe(0)
    for (let i = 0; i < 200; i++) put(store, `${name}/${i}`, i)
    expectSync(store)
  }
  const write = (): void => {
    disk.checkpointAt = 0
    const { checkpoints } = disk
    while (disk.checkpoints === checkpoints) if (!disk.step()) save(store, "/f1", 1)
    disk.checkpointAt = 1 << 30
    for (let i = 0; i < 3 * APART; i++) save(store, "/f1", 1)
  }
  write()
  const settled = file.steps.length - 1
  const leaves: number[] = []
  disk.index.tree.each(({ block, level }) => void (level === 0 && leaves.push(block)))
  // The last ones have only files in the second directory. One of them gets another place with the next tree.
  const leaf = leaves.at(-3)!
  expect(leaf).toBeGreaterThan(0)
  for (let i = 0; i < 200; i++) put(store, `/b/${i}`, i + 1)
  expectSync(store)
  write()
  writeUntilTaken(file, store, leaf)
  // Of all this only what was written there has arrived.
  const left = volume(file.after((step, write) => step < settled || covers(write, leaf)))
  const all = Array.from({ length: 200 }, (_, i) => i)
  expect(all.map((i) => look(left.store, `/a/${i}`))).toEqual(all)
  const found = all.map((i) => look(left.store, `/b/${i}`))
  expect(found).toContain(-Errno.IO)
  for (const [i, value] of found.entries()) expect([i, -Errno.IO]).toContain(value)
})

test.each([1, 3])(
  "a new file after a gap gets no number that a file of the missing commits or of the later ones can have, without commit %i",
  (missing) => {
    const { file, flushOf } = sixCommits()
    const left = file.after((step, write) => step !== flushOf[missing] || !isLog(write))
    const numberOf = (store: Programs, path: string): number => {
      const stat = newStat()
      expect(store.stat(path, true, stat)).toBe(0)
      return stat.ino
    }
    const last = numberOf(laterIn(left)!, "/f6")
    for (let i = 1; i <= 3; i++) {
      const { store } = volume(left)
      save(store, `/g${i}`, i)
      expect(numberOf(store, `/g${i}`)).toBeGreaterThan(last + 1000)
      expect(numberOf(volume(left).store, `/g${i}`)).toBe(numberOf(store, `/g${i}`))
    }
  },
)

test("a segment that the lost log had chosen, but not used, does not mix the new log with it", () => {
  const { file, flushOf } = sixCommits()
  const left = file.after((step, write) => step !== flushOf[3] || !isLog(write))
  const first = volume(left)
  for (let i = 0; i < 3; i++) save(first.store, "/x", i)
  const segments = new Set(first.disk.log.segments)
  expect(segments.size).toBeGreaterThan(1)
  const { disk } = volume(left)
  expect(disk.loss?.later.groups.length).toBe(3)
  expect(disk.log.segments.some((segment) => disk.loss!.later.segments.has(segment))).toBe(false)
})

/** What is in every file of a directory and those below it, without the errors. */
function contentsBelow(store: Programs, path: string): number[] {
  const names: string[] = []
  const h = store.open(path, OpenFlag.READ | OpenFlag.DIRECTORY, 0)
  expect(h).toBeGreaterThan(0)
  const errno = store.readdir(h, 0, (name, _ino, type) => {
    names.push(type === FileType.DIR ? `${path}${name}/` : `${path}${name}`)
    return true
  })
  expect(store.close(h)).toBe(0)
  expect(errno).toBe(0)
  return names
    .filter((name) => !name.endsWith("./"))
    .flatMap((name) => (name.endsWith("/") ? contentsBelow(store, name) : look(store, name)))
}

test("the rescue shows every commit behind a gap, also those of a tab that went on before it and left no root record", () => {
  const first = new Recorder()
  const { store, disk } = volume(first)
  save(store, "/f1", 1)
  disk.checkpointAt = 1
  while (disk.step());
  disk.checkpointAt = Infinity
  const missing = first.steps.length - 1
  for (let i = 2; i <= 6; i++) save(store, `/f${i}`, i)
  // The log of the second commit is missing. The next tab goes on as after the first one, when the directory had fewer names.
  // The root record leads right behind that, so its log begins in the segment that the chunks of the old one lead to.
  const file = new Recorder(first.after((step, write) => step !== missing || !isLog(write)))
  const next = volume(file)
  expect([next.disk.volume.hasGap, look(next.store, "/f3")]).toEqual([true, -Errno.NOENT])
  for (let i = 1; i <= 3; i++) save(next.store, `/g${i}`, 10 + i)
  const later = laterIn(file.after((_, write) => !isRoot(write)))!
  const found = contentsBelow(later, "/").toSorted((a, b) => a - b)
  expect(found).toEqual([3, 4, 5, 6, 11, 12, 13])
  expect(check(later)).toEqual([])
})

test("rescue can name the last file even when no number is left for lost+found", () => {
  const file = new Recorder()
  const { store } = volume(file)
  store.w[Head.NEXT_FILE] = LAST_FILE
  save(store, "/last", 1)
  const missing = file.steps.length - 2
  save(store, "/last", 2)
  const later = laterIn(file.after((step, write) => step !== missing || !isLog(write)))!
  expect(look(later, `/lost+found/#${LAST_FILE}`)).toBe(2)
  expect(check(later)).toEqual([])
})
