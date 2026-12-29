import { afterAll, expect, test } from "bun:test"
import { check } from "../../kernel/audit/store.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { Head, LossState, OpenFlag, PAGE, StoreErrno as Errno } from "../../kernel/core.ts"
import { HandleLost } from "../../../store/disk/disk-file.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { R, readRoot, readRoots } from "../../../store/disk/root.ts"
import { SEGMENT } from "../../../store/disk/space.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted, type Mounted as Opened } from "../mounted.ts"
import { isContents, isLog, isRoot, Recorder, type Write } from "../recorder.ts"
import { readVolume } from "../../../store/disk/volume.ts"
import { reopens } from "./reopens.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import type { Programs } from "../programs.ts"
import { expectRemoved, expectSync, removeIfPresent, writeSome } from "./checked.ts"

await chooseForFile(afterAll)

/** Blocks that a commit gave up are written over only when the commits that name them cannot be the last ones left any more. */

const SIZES = { inodes: 256, pages: 1024 }
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const volume = (file: MemoryFile, sizes = SIZES): Opened => mounted(file, sizes)
/** 0, or why not all of it could be written. */
function put(store: Programs, path: string, value: number, pages = 1): number {
  const h = store.open(path, NEW, 0o644)
  if (h < 0) return h
  const bytes = new Uint8Array(pages * PAGE).fill(value)
  const wrote = writeSome(store, h, bytes)
  expect(store.close(h)).toBe(0)
  if (wrote < 0) return wrote
  return wrote === bytes.length ? 0 : -Errno.NOSPC
}
function save(store: Programs, path: string, value: number, pages = 1): void {
  expect(put(store, path, value, pages)).toBe(0)
  expectSync(store)
}
/** What a file is filled with, or the error. */
function look(store: Programs, path: string, pages = 1): number {
  const h = store.open(path, OpenFlag.READ, 0)
  if (h < 0) return h
  const into = new Uint8Array(pages * PAGE)
  const n = store.read(h, into, 0)
  store.close(h)
  if (n < 0) return n
  return n === into.length && into.every((byte) => byte === into[0]) ? into[0]! : NaN
}
const allRight = ({ store, disk }: Opened): void =>
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])

test("a commit stays whole when of all writes since only the contents of the last ones have arrived", () => {
  const file = new Recorder()
  const first = volume(file)
  save(first.store, "/changed", 1)
  expect(put(first.store, "/old", 2)).toBe(0)
  save(first.store, "/changed", 3)
  // Each tab writes the last commit once more and flushes it, and leaves.
  for (let tab = 0; tab < 3; tab++) volume(file).disk.save()
  const { store } = volume(file)
  const saved = file.steps.length - 1
  save(store, "/changed", 4)
  save(store, "/changed", 5)
  save(store, "/changed", 6)
  const after = volume(file.after((step, write) => step < saved || isContents(write)))
  expect([look(after.store, "/old"), look(after.store, "/changed")]).toEqual([2, 3])
  allRight(after)
})

const FILES = [0, 1, 2]
type Draw = (below: number) => number
const drawer = (seed: number): Draw => {
  let left = seed
  return (below) => {
    left = (Math.imul(left, 1103515245) + 12345) >>> 0
    return (left >>> 16) % below
  }
}
const seen = (store: Programs): number[] => FILES.map((i) => look(store, `/f${i}`))
interface History {
  readonly file: Recorder
  /** What could be saved after so many flushes. */
  readonly states: number[][][]
}
/** Writes the same few files again and again, now and then with a new tree, a deleted file, or a new mount. The values go up from `from`. */
function busy(draw: Draw, file = new Recorder(), from = 1, rounds = 16): History {
  let opened = volume(file)
  // A second cut starts with the files that survived the first, including any unreadable contents.
  const expected = from === 1 ? FILES.map(() => -Errno.NOENT) : seen(opened.store)
  const states = [[expected.slice()]]
  const note = (): void => {
    expect(seen(opened.store)).toEqual(expected)
    const now = expected.slice()
    const before = states.at(-1)!
    // Any of the flushes since the last look can be the one that has saved the change.
    while (states.length < file.steps.length - 1) states.push(before.concat([now]))
    states[file.steps.length - 1] = [now]
  }
  note()
  for (let i = from; i < from + rounds; i++) {
    const index = draw(FILES.length)
    const path = `/f${index}`
    if (draw(5) === 0) {
      const absent = expected[index] === -Errno.NOENT
      expect(opened.store.unlink(path)).toBe(absent ? -Errno.NOENT : 0)
      expected[index] = -Errno.NOENT
    } else {
      expect(put(opened.store, path, i)).toBe(0)
      expected[index] = i
    }
    expectSync(opened.store)
    note()
    opened.disk.checkpointAt = draw(3) === 0 ? 0 : 1 << 30
    for (let steps = draw(6); steps > 0 && opened.disk.step(); steps--) note()
    // A new mount looks for room from the start of the file on, and so comes to what was given up last.
    if (draw(3) === 0) opened = volume(file)
    if (draw(6) === 0) opened.disk.save()
    note()
  }
  return { file, states }
}
type Arrives = (step: number, write: Write) => boolean
/** Of the last flushes up to `last` those with a bit in `missing` have not arrived, or only their contents, which may lie where something else was. */
function without(missing: number, last: number, hasContents: boolean): Arrives {
  const isMissing = (step: number): boolean =>
    step > last || (last - step <= APART && (missing & (1 << (last - step))) !== 0)
  return (step, write) => !isMissing(step) || (hasContents && step <= last && isContents(write))
}
/** Cuts the power after each flush, with each choice of the last ones missing. What comes out the same is looked at once. */
function expectAlwaysSaved({ file, states }: History): void {
  const isFullOf = (write: Write, value: number): boolean =>
    isContents(write) && write.bytes.every((byte) => byte === value)
  const has = (value: number, arrives: Arrives): boolean =>
    file.steps.some((writes, step) =>
      writes.some((write) => arrives(step, write) && isFullOf(write, value)),
    )
  const written = new Set(states.flat(2).filter((value) => value > 0 && has(value, () => true)))
  const tried = new Set<string>()
  const reopen = reopens(SIZES)
  for (let last = 1; last < file.steps.length; last++) {
    const possible = states.slice(Math.max(0, last - APART), last + 2).flat()
    for (let choice = 2; choice < 2 << (Math.min(APART, last) + 1); choice++) {
      const arrives = without(choice >> 1, last, (choice & 1) === 1)
      const disk = file.steps
        .flatMap((writes, step) => writes.map((write) => Number(arrives(step, write))))
        .join("")
      if (tried.has(disk)) continue
      tried.add(disk)
      const found = seen(reopen(readVolume(file.after(arrives))).store)
      // Contents that did not arrive are an error, also when a tree that did names them. Those that did must be there.
      const fits = possible.some((state) =>
        state.every(
          (value, i) =>
            found[i] === value ||
            (found[i] === -Errno.IO && written.has(value) && !has(value, arrives)),
        ),
      )
      expect(
        fits
          ? ""
          : `${found} with ${choice.toString(2)} before ${last}: ${JSON.stringify(possible)}`,
      ).toBe("")
    }
  }
}

test.each([1, 2, 3, 4, 5, 6])(
  "whichever of the last flushes are missing, the volume is as one of the last commits left it, seed %i",
  (seed) => {
    expectAlwaysSaved(busy(drawer(seed)))
  },
  60_000,
)

test.each([1, 2, 3, 4, 5, 6])(
  "the same when the power is cut again soon after that, seed %i",
  (seed) => {
    const draw = drawer(seed)
    const { file } = busy(draw)
    for (let cuts = 0; cuts < 3; cuts++) {
      const last = file.steps.length - 1 - draw(8)
      const left = file.after(without(1 + draw((2 << APART) - 1), last, draw(2) === 0))
      expectAlwaysSaved(busy(draw, new Recorder(left), 101, 3))
    }
  },
  60_000,
)

const MIB = SEGMENT / PAGE
/** A volume that may have so many MiB, filled with files of 1 MiB until nothing more is taken. */
function full(mib: number, file = new MemoryFile()): Opened & { file: MemoryFile; made: number } {
  file.limit = mib * SEGMENT
  const opened = volume(file)
  let made = 0
  for (; ; made++) {
    const errno = put(opened.store, `/f${made}`, made + 1, MIB)
    if (errno === 0) continue
    expect(errno).toBe(-Errno.NOSPC)
    break
  }
  removeIfPresent(opened.store, `/f${made}`)
  expectSync(opened.store)
  return { ...opened, file, made }
}
/** What must fit before a full disk takes anything: all pages in memory, and a file. */
const ENOUGH = SIZES.pages / MIB + 1

test("on a full disk, what is deleted gives room to the very next call", () => {
  const { store, disk, file, made } = full(24)
  expect(made).toBeGreaterThan(2 * ENOUGH)
  for (let round = 0; round < 6; round++) {
    for (let i = 0; i < ENOUGH; i++) expect(store.unlink(`/f${i}`)).toBe(0)
    for (let i = 0; i < ENOUGH; i++) expect(put(store, `/f${i}`, i + 1, MIB)).toBe(0)
    expectSync(store)
    allRight({ store, disk })
  }
  const after = volume(file)
  expect(Array.from({ length: made }, (_, i) => look(after.store, `/f${i}`, MIB))).toEqual(
    Array.from({ length: made }, (_, i) => i + 1),
  )
})

test("the same when it is so much that the disk does not wait for a program to ask", () => {
  const { store, disk, made } = full(100)
  for (let i = 1; i < made; i++) expect(store.unlink(`/f${i}`)).toBe(0)
  expect(put(store, "/next", 7, MIB)).toBe(0)
  expectSync(store)
  allRight({ store, disk })
})

test("nothing is refused for lack of room while blocks are held back", () => {
  const { store, disk } = full(24)
  let refused = 0
  for (let i = 0; i < 400; i++) {
    const path = `/f${i % 7}`
    if (i % 3 === 0) removeIfPresent(store, path)
    const errno = put(store, path, 1, 1 + (i % 5) * 128)
    if (errno === 0) continue
    refused++
    expect([errno, disk.volume.held.count]).toEqual([-Errno.NOSPC, 0])
  }
  expect(refused).toBeGreaterThan(0)
  expectSync(store)
  allRight({ store, disk })
})

test("a long log makes room before a full disk refuses anything", () => {
  const file = new MemoryFile()
  file.limit = 24 * SEGMENT
  const { store, disk } = volume(file)
  disk.checkpointAt = Infinity
  while (disk.log.segments.length < 6) save(store, "/a", 1)
  let made = 0
  for (; ; made++) {
    const result = put(store, `/f${made}`, 2, MIB)
    if (result === 0) continue
    expect(result).toBe(-Errno.NOSPC)
    break
  }
  expect(disk.log.segments.length).toBe(2)
  // All but the pages in memory, and four segments for the log.
  expect(made).toBeGreaterThan(24 - SIZES.pages / MIB - 4 - 2)
  expect(store.unlink(`/f${made}`)).toBe(0)
  expectSync(store)
  allRight({ store, disk })
})

test("a write that the disk refuses is tried again, once the tree before this one is free", () => {
  const file = new MemoryFile()
  const { store, disk } = volume(file)
  for (let i = 0; i < 24; i++) {
    save(store, `/${i}`, 1)
    if (i % 12 !== 11) continue
    disk.checkpointAt = 1
    while (disk.step());
    disk.checkpointAt = Infinity
  }
  expect([disk.checkpoints, disk.volume.held.count]).toEqual([2, 0])
  /** How many flushes had returned at each try to write contents. */
  const tries: number[] = []
  file.write = (from, options) => {
    if (options.at >= 2 * PAGE && tries.push(file.flushes) === 1)
      throw new DOMException("no more room", "QuotaExceededError")
    return MemoryFile.prototype.write.call(file, from, options)
  }
  save(store, "/b", 2)
  expect(tries[1]).toBeGreaterThan(tries[0]!)
  expect(look(volume(file).store, "/b")).toBe(2)
})

test("a volume that was full and is opened again has the room of what was deleted last", () => {
  const { store, file } = full(24)
  for (let i = 0; i < ENOUGH; i++) expect(store.unlink(`/f${i}`)).toBe(0)
  expectSync(store)
  const next = volume(file)
  for (let i = 0; i < ENOUGH - 1; i++) expect(put(next.store, `/g${i}`, i + 1, MIB)).toBe(0)
  expectSync(next.store)
  allRight(next)
})

test("a tab that only reads flushes once, also when the last commits of a full volume gave something up", () => {
  const { store, file } = full(24)
  for (let i = 0; i < ENOUGH; i++) expect(store.unlink(`/f${i}`)).toBe(0)
  expectSync(store)
  for (let tab = 0; tab < 3; tab++) {
    const { flushes } = file
    const { disk } = volume(file)
    for (let turn = 0; turn < 8; turn++) disk.save()
    expect(file.flushes - flushes).toBe(1)
  }
  // The room is there for whoever wants to write.
  const next = volume(file)
  expect([put(next.store, "/new", 1, 1), next.store.sync()]).toEqual([0, 0])
})

test.each([0, 1, 20])(
  "a full volume from which much was deleted last takes the first write of the next tab, after %i turns without one",
  (turns) => {
    const { store, file } = full(24)
    for (let i = 0; i < ENOUGH; i++) expect(store.unlink(`/f${i}`)).toBe(0)
    expectSync(store)
    const next = volume(file)
    for (let turn = 0; turn < turns; turn++) {
      next.disk.step()
      next.disk.save()
    }
    expect([put(next.store, "/new", 1), next.store.sync()]).toEqual([0, 0])
    allRight(next)
  },
)

test("after a flush that failed on a full volume, nothing more is written, and programs hear of an error and not of a full disk", () => {
  for (let which = 1; which <= 12; which++) {
    const { file } = full(24)
    const { store } = volume(file)
    let flushes = 0
    file.flush = () => {
      if (++flushes === which) throw new DOMException("I/O error", "InvalidStateError")
      MemoryFile.prototype.flush.call(file)
    }
    for (let i = 1; i < 12 && store.w[Head.FAILED] === 0; i++) {
      expectRemoved(store, `/f${i}`)
      const answer = store.sync()
      expect(answer).toBe(flushes === which ? -Errno.IO : 0)
    }
    const hasFailed = store.w[Head.FAILED] !== 0
    expect([hasFailed, flushes, put(store, "/new", 1)]).toEqual([true, which, -Errno.IO])
  }
})

test("a file that is written and deleted again and again leaves no more than a few of it behind", () => {
  const file = new MemoryFile()
  const { store, disk } = volume(file, { ...SIZES, pages: 8 * MIB })
  let most = 0
  for (let round = 0; round < 12; round++) {
    // 24 MiB, more than memory has room for.
    for (let part = 0; part < 6; part++)
      expect(put(store, `/large${part}`, round + 1, 4 * MIB)).toBe(0)
    if (round % 2 === 0) expectSync(store)
    for (let part = 0; part < 6; part++) expect(store.unlink(`/large${part}`)).toBe(0)
    expectSync(store)
    most = Math.max(most, disk.volume.held.count)
  }
  expect(most).toBeGreaterThan(0)
  expect(most).toBeLessThanOrEqual(64 * MIB)
  expect(file.getSize()).toBeLessThan(140 * SEGMENT)
  allRight({ store, disk })
}, 60_000)

test("blocks that were free, because the file has been made shorter since, are no reason to make it longer", () => {
  const file = new MemoryFile()
  const { store, disk } = volume(file)
  // Many more than what is set aside for deletions, which the file keeps. The last ones are few enough to be held back.
  for (let i = 0; i < 80; i++) save(store, `/f${i}`, 1, MIB)
  for (let i = 0; i < 50; i++) expect(store.unlink(`/f${i}`)).toBe(0)
  expectSync(store)
  for (let i = 50; i < 80; i++) expect(store.unlink(`/f${i}`)).toBe(0)
  expectSync(store)
  const long = file.getSize()
  // Each time the file is open again, there is a flush and no new commit.
  for (let i = 0; i <= APART; i++) {
    expect(disk.isStillMine()).toBe(true)
    disk.save()
  }
  const short = file.getSize()
  expect(short).toBeLessThan(long)
  file.limit = short
  const next = volume(file)
  allRight(next)
  save(next.store, "/g", 2, MIB)
  allRight(next)
})

test("when more flushes are missing than blocks are held back for, the page is told of the commit that has to go", () => {
  const file = new Recorder()
  const { store } = volume(file)
  save(store, "/a", 1)
  expect(put(store, "/old", 2)).toBe(0)
  save(store, "/a", 3)
  const saved = file.steps.length - 1
  for (let i = 0; i < 3 * APART; i++) save(store, "/a", 10 + i)
  // The last commit's log has arrived too, or a root record that was written after that commit.
  const after = volume(
    file.after(
      (step, write) => step < saved || isContents(write) || step === file.steps.length - 2,
    ),
  )
  expect(Atomics.load(after.store.w, Head.LOSS)).toBe(LossState.FOUND)
  allRight(after)
})

const LAST = [
  ["/f1", 3],
  ["/f0", 4],
] as const
test.each([1, 2, 3].flatMap((seed) => LAST.map((_, i) => [i + 1, seed] as const)))(
  "the same when the first cut has left only the log of the last commits: %i, seed %i",
  (count, seed) => {
    const file = new Recorder()
    const { store } = volume(file)
    save(store, "/f0", 1)
    save(store, "/f1", 2)
    const saved = file.steps.length - 1
    for (const [path, value] of LAST.slice(0, count)) save(store, path, value)
    const left = file.after((step, write) => step < saved || !isContents(write))
    // The very last one looks as if it had been cut off.
    expect(seen(volume(left).store)).toEqual([1, count === 1 ? 2 : -Errno.IO, -Errno.NOENT])
    expectAlwaysSaved(busy(drawer(seed), new Recorder(left), 101, 3))
  },
  60_000,
)

test.each([1, 2, 3, 4, 5].flatMap((end) => [1, 2, 3].map((seed) => [end, seed] as const)))(
  "the same when a tab wipes that commit and ends before its flush %i has returned, seed %i",
  (end, seed) => {
    const before = new Recorder()
    const { store } = volume(before)
    save(store, "/f0", 1)
    save(store, "/f1", 2)
    const saved = before.steps.length - 1
    save(store, "/f0", 3)
    const file = new Recorder(before.after((step, write) => step < saved || !isContents(write)))
    let flushes = 0
    file.flush = () => {
      if (++flushes === end) throw new HandleLost("ended")
      Recorder.prototype.flush.call(file)
    }
    const wipes = volume(file)
    expect(seen(wipes.store)).toEqual([1, 2, -Errno.NOENT])
    expect(put(wipes.store, "/new", 1)).toBe(0)
    wipes.disk.save()
    expect(flushes).toBe(end)
    file.flush = Recorder.prototype.flush
    // The system has gone on, so the next tab sees all that the first one wrote.
    expectAlwaysSaved(busy(drawer(seed), file, 101, 3))
  },
  60_000,
)

test("the first save of a tab writes nothing new before its record is safe, and every later one is a single flush", () => {
  const before = new Recorder()
  save(volume(before).store, "/f0", 1)
  // The first two records of a volume are equally young, so the second tab waits for longer.
  const { store } = volume(before)
  save(store, "/f0", 2)
  const saved = before.steps.length - 1
  save(store, "/f0", 3)
  const isCut = (step: number, write: Write): boolean => step < saved || !isContents(write)
  // After an ordinary end and after a power cut, because nobody can tell them apart for sure.
  for (const arrived of [() => true, isCut]) {
    const file = new Recorder(before.after(arrived))
    const { store, disk } = volume(file)
    const kept = disk.log.group
    save(store, "/new", 9)
    // The first flush can repeat the last commit. After a cut, both records must confirm
    // the retained commit before anything can clear the entry that proved its save.
    const wrote = file.steps.map((writes) => writes.some((write) => !isRoot(write)))
    const next = wrote.indexOf(true, 1)
    if (arrived === isCut) {
      const certain = file.after((step) => step < next - APART)
      expect(readRoots(certain).map((root) => root[R.LOG_SAVED])).toEqual([kept, kept])
    } else expect(next).toBe(1 + APART)
    const first = file.steps.length
    save(store, "/new", 10)
    expect(file.steps.length).toBe(first + 1)
    // The same tab, after its file was closed for a while: only its mark is new.
    expect(disk.isStillMine()).toBe(true)
    save(store, "/new", 11)
    expect(file.steps.length).toBe(first + 3)
  }
})

/** The contents of a saved commit are missing, so the first mount begins a new tree. Of its last flushes only that tree is missing. */
function withoutNewTree(): { file: MemoryFile; tree: number } {
  const first = new Recorder()
  const { store } = volume(first)
  save(store, "/old", 1)
  for (let i = 0; i <= 2 * APART; i++) save(store, "/new", 10 + i)
  const from = first.steps.length - 1
  save(store, "/new", 20)
  // The next owner's first record says that all of it was saved.
  expect(volume(first).store.sync()).toBe(0)
  const second = new Recorder(first.after((step, write) => step < from || !isContents(write)))
  save(volume(second).store, "/old", 2)
  const tree = readRoot(second)![R.TREE]! * PAGE
  expect(tree).toBeGreaterThan(0)
  const last = second.steps.length - 1 - APART
  return { file: second.after((step, write) => step < last || write.at !== tree), tree }
}

test("what a mount has left out stays out when it writes the tree that was missing to the same place", () => {
  const { file, tree } = withoutNewTree()
  const third = new Recorder(file)
  const { store } = volume(third)
  const old = look(store, "/old")
  save(store, "/new", 30)
  for (let end = 0; end < third.steps.length; end++) {
    for (let missing = 0; missing <= APART; missing++) {
      // Of the last flushes only the tree has arrived.
      const file = third.after(
        (step, write) => step < end - missing || (step <= end && write.at === tree),
      )
      const after = volume(file)
      expect([end, missing, look(after.store, "/old")]).toEqual([end, missing, old])
      allRight(after)
    }
  }
})

const Moment = {
  FLUSH: "a flush",
  LOST: "a write that is gone",
  THERE: "a write that is there",
} as const
const ENDS = [0, 1, 2, 3, 4, 5, 6, 7, 8].flatMap((flushes) =>
  Object.values(Moment).map((moment) => [flushes, moment] as const),
)
test.each(ENDS)(
  "a file that ends soon after a mount has left something out goes on when it is open again: after %i flushes, in %s",
  (flushes, moment) => {
    const file = new Recorder(withoutNewTree().file)
    const { store, disk } = volume(file)
    const old = look(store, "/old")
    let left = flushes
    let isEnded = false
    const end = (): never => {
      left = Infinity
      isEnded = true
      throw new HandleLost("ended")
    }
    file.write = (from, options) => {
      const isLast = left === 0 && moment !== Moment.FLUSH
      if (!isLast || moment === Moment.THERE) Recorder.prototype.write.call(file, from, options)
      return isLast ? end() : from.length
    }
    file.flush = () => {
      if (left === 0 && moment === Moment.FLUSH) end()
      left--
      Recorder.prototype.flush.call(file)
    }
    for (const [path, value] of [
      ["/c", 7],
      ["/d", 8],
    ] as const) {
      expect(put(store, path, value)).toBe(0)
      disk.save(true)
      if (!isEnded) continue
      isEnded = false
      expect(disk.isStillMine()).toBe(true)
      disk.save(true)
    }
    const after = volume(file)
    expect(["/old", "/c", "/d"].map((path) => look(after.store, path))).toEqual([old, 7, 8])
    allRight(after)
  },
)

test("a tab that only reads flushes once after a gap, and leaves the root records alone", () => {
  const file = new Recorder(withoutNewTree().file)
  const before = readRoots(file)
  const { disk } = volume(file)
  const flushes = file.steps.length
  for (let turn = 0; turn < 8; turn++) {
    disk.save()
    disk.step()
  }
  expect([file.steps.length - flushes, readRoots(file)]).toEqual([1, before])
})

test("the same when the crash has left a file without a name, which only the next commit drops", () => {
  const first = new Recorder()
  const { store } = volume(first)
  const h = store.open("/open", NEW, 0o644)
  expect(store.write(h, new Uint8Array(PAGE).fill(1), 0)).toBe(PAGE)
  expect(store.unlink("/open")).toBe(0)
  save(store, "/old", 1)
  const missing = first.steps.length - 1
  for (let i = 2; i < 5; i++) save(store, "/new", i)
  const file = new Recorder(first.after((step) => step !== missing))
  const before = readRoots(file)
  const opened = volume(file)
  expect([opened.disk.volume.hasGap, opened.disk.volume.nameless.length]).toEqual([true, 1])
  const flushes = file.steps.length
  for (let turn = 0; turn < 8; turn++) {
    opened.disk.save()
    opened.disk.step()
  }
  expect([file.steps.length - flushes, readRoots(file)]).toEqual([1, before])
  save(opened.store, "/new", 5)
  const next = volume(file)
  expect([next.disk.volume.nameless.length, look(next.store, "/old")]).toEqual([0, 1])
  allRight(next)
})

test.each([false, true])(
  "a commit that a mount has left out does not count after a person has seen the note either, with a sync before that: %p",
  (isAsked) => {
    const file = new Recorder()
    const { store } = volume(file)
    save(store, "/a", 1)
    save(store, "/b", 2)
    const saved = file.steps.length - 1
    save(store, "/b", 3)
    save(store, "/a", 4)
    const second = new Recorder(file.after((step, write) => step < saved || !isContents(write)))
    const next = volume(second)
    expect(["/a", "/b"].map((path) => look(next.store, path))).toEqual([1, -Errno.IO])
    if (isAsked) expectSync(next.store)
    next.disk.forgetLoss()
    save(next.store, "/c", 5)
    const tree = readRoot(second)![R.TREE]! * PAGE
    const flush = second.steps.findIndex((writes) => writes.some(({ at }) => at === tree))
    expect(flush).toBeGreaterThan(0)
    // The new tree is missing, and the record that names it is there.
    const after = volume(second.after((step, write) => step !== flush || isRoot(write)))
    expect(look(after.store, "/a")).toBe(1)
  },
)

test("a commit whose contents are missing stays, and is told of, when the one after it is left out", () => {
  const file = new Recorder()
  const { store } = volume(file)
  save(store, "/a", 1)
  const saved = file.steps.length - 1
  save(store, "/b", 2)
  save(store, "/c", 3)
  const left = file.after((step, write) => step < saved || !isContents(write))
  for (let mounts = 0; mounts < 3; mounts++) {
    const next = volume(left)
    expect(["/a", "/b", "/c"].map((path) => look(next.store, path))).toEqual([
      1,
      -Errno.IO,
      -Errno.NOENT,
    ])
    expect(Atomics.load(next.store.w, Head.LOSS)).toBe(LossState.FOUND)
    allRight(next)
    save(next.store, `/d${mounts}`, 4)
  }
})

test("a commit that a mount has left out stays out, also in a volume whose first commits were all lost", () => {
  // Of a new volume only contents have arrived, so the next mount says that all is lost.
  const first = new Recorder()
  save(volume(first).store, "/z", 1)
  const second = new Recorder(first.after((_, write) => isContents(write)))
  save(volume(second).store, "/left-out", 2)
  const third = new Recorder(second.after((_, write) => !isContents(write)))
  const { store } = volume(third)
  expect(Atomics.load(store.w, Head.LOSS)).toBe(LossState.FOUND)
  expect(look(store, "/left-out")).toBe(-Errno.NOENT)
  save(store, "/next", 3)
  const last = third.steps.length - 2
  for (let missing = 0; missing <= APART; missing++) {
    // Of the last flushes only the log has arrived.
    const after = volume(third.after((step, write) => step <= last - missing || isLog(write)))
    expect([missing, look(after.store, "/left-out")]).toEqual([missing, -Errno.NOENT])
    allRight(after)
  }
})

test("after a gap, a flush that fails while blocks are held back is the last thing that happens to the file", () => {
  const before = new Recorder()
  const { store } = volume(before)
  save(store, "/a", 1)
  // Gives up a block, and is the last commit that the next mount can go by.
  save(store, "/a", 2)
  const missing = before.steps.length - 1
  save(store, "/b", 3)
  save(store, "/c", 4)
  const file = new Recorder(before.after((step) => step !== missing))
  const next = volume(file)
  expect(Atomics.load(next.store.w, Head.LOSS)).toBe(LossState.FOUND)
  // Its file ends again and again before it has anything to save. Then its records are old enough, and the blocks are not.
  for (let i = 0; i < APART - 1; i++) {
    next.disk.save()
    expect(next.disk.isStillMine()).toBe(true)
  }
  next.disk.save()
  expect([next.disk.volume.hasGap, next.disk.volume.held.count]).toEqual([true, 1])
  let isBroken = false
  file.flush = () => {
    isBroken = true
    throw new DOMException("I/O error", "InvalidStateError")
  }
  const late: number[] = []
  file.write = (bytes, options) => {
    if (isBroken) late.push(options.at)
    return Recorder.prototype.write.call(file, bytes, options)
  }
  expect(put(next.store, "/d", 5)).toBe(0)
  expect(next.store.sync()).toBe(-Errno.IO)
  expect([next.store.w[Head.FAILED] !== 0, late]).toEqual([true, []])
})

/** Full, and the log of one of the last commits is missing. The commits around it gave blocks up. */
function fullWithGap(): Recorder {
  const file = new Recorder()
  const { store } = full(24, file)
  const flushes = ["/f1", "/f2", "/f3", "/f4"].map((path) => {
    expect([store.unlink(path), store.sync()]).toEqual([0, 0])
    return file.steps.length - 2
  })
  const left = new Recorder(file.after((step, write) => step !== flushes[2] || !isLog(write)))
  left.limit = file.limit
  return left
}
/** Delete a file while the sync of another program flushes for the `moment`th time after a gap. False if it doesn't flush so often. */
function deleteDuringSync(moment: number): boolean {
  const file = fullWithGap()
  const { store, disk } = volume(file)
  expect([disk.volume.hasGap, store.w[Head.FULL]]).toEqual([true, Errno.NOSPC])
  let flushes = 0
  file.flush = () => {
    Recorder.prototype.flush.call(file)
    if (++flushes === moment) store.unlink("/f7")
  }
  expectSync(store)
  if (flushes < moment) return false
  expectSync(store)
  const after = volume(file)
  expect([moment, look(after.store, "/f7", MIB)]).toEqual([moment, -Errno.NOENT])
  allRight(after)
  return true
}

test("what a program deletes while the sync of another one makes room after a gap stays deleted", () => {
  let moments = 0
  while (deleteDuringSync(moments + 1)) moments++
  expect(moments).toBeGreaterThan(1)
})

/**
 * A large file is deleted by the last commit in a segment of the log, and the volume's file is opened anew a few times. Each
 * time costs a flush, and no commit. So the next commit can give the log a segment that this file had.
 */
function withLogInOldSegment(file: MemoryFile, opened: number): Opened {
  const { store, disk } = volume(file)
  save(store, "/large", 1, 600)
  for (let i = 0; disk.log.place.at !== SEGMENT - PAGE; i++) save(store, "/small", i % 200)
  expect([store.unlink("/large"), store.sync(), disk.log.place.at]).toEqual([0, 0, 0])
  for (let i = 0; i < opened; i++) {
    expect(disk.isStillMine()).toBe(true)
    disk.save()
  }
  return { store, disk }
}

test.each([0, 1, 2, 3, 4, 5])(
  "a volume opens after a large file was deleted and the page was hidden and shown %d times",
  (shown) => {
    const file = new MemoryFile()
    save(withLogInOldSegment(file, shown).store, "/small", 201)
    const after = volume(file)
    expect([look(after.store, "/small"), look(after.store, "/large")]).toEqual([201, -Errno.NOENT])
    allRight(after)
  },
)

test("the log behind a gap is kept, also where the last commit before the gap still held blocks back", () => {
  const file = new Recorder()
  const { store, disk } = withLogInOldSegment(file, APART)
  const missing = file.steps.length - 1
  save(store, "/lost", 2)
  const { segment } = disk.log.place
  for (let i = 0; disk.log.place.segment === segment; i++) save(store, "/small", i % 200)
  save(store, "/last", 3)
  const last = disk.log.place.segment
  const after = volume(file.after((step) => step !== missing))
  expect(Atomics.load(after.store.w, Head.LOSS)).toBe(LossState.FOUND)
  expect(after.disk.volume.kept.segments.has(last)).toBe(true)
  allRight(after)
})
