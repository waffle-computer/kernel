import { afterAll, expect, test } from "bun:test"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { checksum } from "../../../store/log/checksum.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { HandleLost } from "../../../store/disk/disk-file.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { firstRoot, leadsToSame, R, readRoots, Root } from "../../../store/disk/root.ts"
import { Trouble } from "../../../store/disk/damage.ts"
import { NotWritten, SEGMENT } from "../../../store/disk/space.ts"
import { MemoryFile } from "../memory-file.ts"
import { Recorder } from "../recorder.ts"
import { readVolume } from "../../../store/disk/volume.ts"
import { reopens } from "./reopens.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { mounted } from "../mounted.ts"
import type { Programs } from "../programs.ts"
import {
  createFile,
  expectSync,
  expectTrouble,
  pageValue as valueOf,
  putPages as put,
} from "./checked.ts"

await chooseForFile(afterAll)

/**
 * An owner writes its first root records over the newest one. A disk without room may take a part of such a write only,
 * and the newest record is torn then. Whoever opens the file again and finds a part of a record opens the volume anew. That
 * may cost what was not saved yet, and nothing else: one of the two records is always whole and leads to all that was saved.
 */
const SIZES = { inodes: 256, pages: 256 }
const PLACES = 2 * PAGE
interface Volume {
  store: Programs
  disk: SharedDisk
}
function volume(file: MemoryFile): Volume {
  return mounted(file, SIZES)
}
const ROOT_BYTES = 128
const SUM_SEED = 1
/** From now on only so many bytes of a root record that says something new get to the disk. */
function tearRoots(file: MemoryFile, taken = ROOT_BYTES / 2): void {
  file.write = (from, options) => {
    const old = file.bytesAt(options.at, from.length)
    if (options.at >= PLACES || from.every((byte, i) => byte === old[i]))
      return MemoryFile.prototype.write.call(file, from, options)
    MemoryFile.prototype.write.call(file, from.subarray(0, taken), options)
    throw new DOMException("no more room", "QuotaExceededError")
  }
}

function expectQuota(root: Root): void {
  try {
    root.write(0)
  } catch (error) {
    if (!(error instanceof NotWritten)) throw error
    expect(error.errno).toBe(Errno.NOSPC)
    return
  }
  throw new Error("the root write succeeded")
}

const COMMITS = [0, 1, 2, 3, 4, 5, 6]
const CUTS = Array.from({ length: ROOT_BYTES + 1 }, (_, taken) => taken)
/** Two tests open volumes for every cut. Beside other tests on a busy computer that has taken longer than the 30 seconds that a test has. */
const HANG_MS = 120_000
/** In bytes. Up to its generation a record is like any other of its volume. */
const GENERATION_AT = R.GENERATION * 4
const MARK_AT = R.OWNER * 4

interface Kept extends Volume {
  readonly file: MemoryFile
}
/** An owner whose write of a root record ended after so many bytes, and who let go of the file then. */
function torn(commits: number, taken?: number): Kept {
  const file = new MemoryFile()
  const first = volume(file)
  put(first.store, "/a", 1)
  expectSync(first.store)
  const it = volume(file)
  for (let i = 1; i <= commits; i++) {
    put(it.store, "/b", i)
    expectSync(it.store)
  }
  expect(it.disk.isStillMine()).toBe(true)
  tearRoots(file, taken)
  put(it.store, "/c", 3)
  expectSync(it.store, -Errno.NOSPC)
  file.write = MemoryFile.prototype.write
  return { ...it, file }
}
const valuesOf = ({ store }: Volume): number[] =>
  ["/a", "/b", "/c"].map((path) => valueOf(store, path))
const reopen = reopens(SIZES)
function expectSaved(file: MemoryFile, path: string, value: number): void {
  const { store } = reopen(readVolume(file.crashed(() => false)))
  expect(valueOf(store, path)).toBe(value)
}
const opensWith = (file: MemoryFile, values: readonly number[]): void => {
  for (const keeps of [true, false]) {
    const after = reopen(readVolume(file.crashed(() => keeps)))
    expect(valuesOf(after)).toEqual(values.slice())
    expect(checkDisk(after.store, after.disk)).toEqual([])
  }
}
/** The same volume goes on, and has all that was saved before and since. */
function goesOn({ store, disk, file }: Kept, commits: number): void {
  expect(disk.isStillMine()).toBe(true)
  expectSync(store)
  opensWith(file, [1, commits, 3])
}

test.each(COMMITS)(
  "a root record that was torn after %i commits costs what was not saved, and nothing else",
  (commits) => {
    const { disk, file } = torn(commits)
    const saved = [1, commits > 0 ? commits : -Errno.NOENT]
    // Whatever has reached the disk of that.
    opensWith(file, saved.concat(-Errno.NOENT))
    expect(disk.isStillMine()).toBe(false)
    const next = volume(file)
    put(next.store, "/c", 4)
    expectSync(next.store)
    opensWith(file, saved.concat(4))
  },
)

test.each([1, 2])(
  "a write that got there as a whole or not at all leaves the volume to its owner: after %i commits",
  (commits) => {
    for (const taken of [0, GENERATION_AT, ROOT_BYTES]) goesOn(torn(commits, taken), commits)
  },
)

test.each([1, 2])(
  "whoever goes on after a write that ended at any byte has all that was saved, and whoever does not leaves it: after %i commits",
  (commits) => {
    for (const taken of CUTS) {
      const it = torn(commits, taken)
      if (it.disk.isStillMine()) goesOn(it, commits)
      else opensWith(it.file, [1, commits, -Errno.NOENT])
    }
  },
  HANG_MS,
)

test.each(COMMITS)(
  "while the disk refuses, no torn write goes over the only whole record: after %i commits",
  (commits) => {
    const file = new MemoryFile()
    const first = volume(file)
    put(first.store, "/a", 1)
    expectSync(first.store)
    const { store, disk } = volume(file)
    for (let i = 1; i <= commits + 1; i++) {
      put(store, "/a", i)
      expectSync(store)
    }
    put(store, "/b", 1)
    file.write = () => {
      throw new DOMException("no more room", "QuotaExceededError")
    }
    expectSync(store, -Errno.NOSPC)
    // Nothing of that is there, so it goes on after the file was opened again. Then every write is torn.
    expect(disk.isStillMine()).toBe(true)
    tearRoots(file)
    for (let i = 0; i < 4; i++) {
      expectSync(store, -Errno.NOSPC)
      opensWith(file, [commits + 1, -Errno.NOENT, -Errno.NOENT])
    }
    expect(disk.isStillMine()).toBe(false)
  },
)

/** The file without its older root record, and with only so many bytes of the one in the second place. */
function cutRecord(from: MemoryFile, bytes: number): MemoryFile {
  const file = new MemoryFile(from)
  file.write(new Uint8Array(PAGE), { at: 0 })
  file.write(from.bytesAt(PAGE, bytes), { at: PAGE })
  file.write(new Uint8Array(PAGE - bytes), { at: PAGE + bytes })
  return file
}

/**
 * One record in 256 ends with a zero byte, and then it is whole without that byte. Changes the one in the second place, which has
 * random numbers, until it ends with exactly one.
 */
function endWithZero(file: MemoryFile): void {
  const record = new Int32Array(file.bytesAt(PAGE, ROOT_BYTES).slice().buffer)
  const hasOne = (): boolean => record[R.SUM]! >>> 24 === 0 && record[R.SUM]! >>> 16 !== 0
  while (!hasOne()) {
    record[R.OWNER]!++
    record[R.SUM] = checksum(record, 0, R.SUM, SUM_SEED)
  }
  file.write(new Uint8Array(record.buffer), { at: PAGE })
}

test(
  "a new volume opens when its very first record was cut after any byte, and one with something in it stays as it is",
  () => {
    const first = new MemoryFile()
    volume(first).disk.save()
    expect(readRoots(first).length).toBe(1)
    const used = new MemoryFile(first)
    const { store } = volume(used)
    put(store, "/a", 1)
    expectSync(store)
    endWithZero(used)
    for (let bytes = 1; bytes < ROOT_BYTES; bytes++) {
      const file = cutRecord(first, bytes)
      const { store } = volume(file)
      put(store, "/b", 2)
      expectSync(store)
      expectSaved(file, "/b", 2)
    }
    // Its last byte is a zero, like what the file has there without it.
    expect(valueOf(volume(cutRecord(used, ROOT_BYTES - 1)).store, "/a")).toBe(1)
    for (let bytes = 1; bytes < ROOT_BYTES - 1; bytes++) {
      const damaged = cutRecord(used, bytes)
      const before = damaged.bytesAt(0, damaged.getSize())
      const identified = bytes >= R.VERSION * Int32Array.BYTES_PER_ELEMENT
      expectTrouble(() => volume(damaged), identified ? Trouble.DAMAGED : Trouble.FOREIGN)
      expect(damaged.bytesAt(0, damaged.getSize())).toEqual(before)
    }
  },
  HANG_MS,
)

test("the second tab of a volume can tear the newest record without harm, also when the flush with the very first one is missing", () => {
  const file = new Recorder()
  const { store } = volume(file)
  put(store, "/a", 1)
  expectSync(store)
  const commit = file.steps.length - 2
  file.write = (from, options) => {
    const old = file.bytesAt(options.at, from.length)
    const isNew = options.at < PLACES && from.some((byte, i) => byte !== old[i])
    const taken = isNew ? from.subarray(0, ROOT_BYTES / 2) : from
    Recorder.prototype.write.call(file, taken, options)
    if (isNew) throw new DOMException("no more room", "QuotaExceededError")
    return from.length
  }
  const second = volume(file)
  put(second.store, "/b", 2)
  expectSync(second.store, -Errno.NOSPC)
  for (let end = commit + 1; end < file.steps.length; end++) {
    for (let missing = Math.max(0, end - APART); missing <= end; missing++) {
      const left = volume(file.after((step) => step <= end && step !== missing))
      if (missing !== commit)
        expect([end, missing, valueOf(left.store, "/a")]).toEqual([end, missing, 1])
    }
  }
})

test("a record that was torn is written again in its own place, however many flushes have come since", () => {
  const file = new MemoryFile()
  file.truncate(PLACES)
  const root = new Root(file, firstRoot(SEGMENT / PAGE))
  const flush = (): void => {
    file.flush()
    root.flushed()
  }
  for (let i = 0; i < 12; i++) {
    root.write(0)
    flush()
  }
  root.claim(0)
  flush()
  root.change((words) => {
    words[R.NEXT_FILE] = 7
  })
  tearRoots(file)
  expectQuota(root)
  const [whole] = readRoots(file)
  for (let i = 0; i < 9; i++) flush()
  expectQuota(root)
  expect(readRoots(file)).toEqual([whole!])
  file.write = MemoryFile.prototype.write
  root.write(0)
  expect(readRoots(file)).toContainEqual(whole!)
})

// ---- Another tab has the file meanwhile ----

test.each([1, 2])(
  "whoever only looked meanwhile has changed nothing: after %i commits",
  (commits) => {
    const it = torn(commits, 0)
    volume(it.file).disk.save()
    goesOn(it, commits)
  },
)

test("a torn record that was there already when a volume was opened ends nobody, and the next commit goes over it", () => {
  const { file } = torn(2)
  const [whole] = readRoots(file)
  expect(readRoots(file).length).toBe(1)
  const { store, disk } = volume(file)
  for (let i = 0; i < 6; i++) {
    disk.save()
    expect(disk.isStillMine()).toBe(true)
  }
  const changed: number[] = []
  file.write = (from, options) => {
    const old = file.bytesAt(options.at, from.length)
    if (options.at < PLACES && from.some((byte, i) => byte !== old[i])) changed.push(options.at)
    return MemoryFile.prototype.write.call(file, from, options)
  }
  put(store, "/c", 3)
  expectSync(store)
  // The whole one stays until the new one is old enough.
  const place = (whole![R.GENERATION]! & 1) * PAGE
  expect(changed).toEqual([PAGE - place, place])
  opensWith(file, [1, 2, 3])
})

test.each([1, 2])(
  "whoever got only a part of a root record to the disk counts as another owner: after %i commits",
  (commits) => {
    const { disk, file } = torn(commits, 0)
    const other = volume(file)
    tearRoots(file)
    put(other.store, "/d", 4)
    expectSync(other.store, -Errno.NOSPC)
    file.write = MemoryFile.prototype.write
    expect(disk.isStillMine()).toBe(false)
    opensWith(file, [1, commits, -Errno.NOENT])
  },
)

test.each([1, 2])(
  "whoever had the file meanwhile and saved something is the owner: after %i commits",
  (commits) => {
    const { disk, file } = torn(commits, 0)
    const other = volume(file)
    put(other.store, "/d", 4)
    expectSync(other.store)
    expectSaved(file, "/d", 4)
    expect(disk.isStillMine()).toBe(false)
  },
)

const THEIRS = [1, 2, 3, 4, 5, 6].flatMap((theirs) =>
  [0, ROOT_BYTES / 2].map((taken) => [theirs, taken] as const),
)
test.each(THEIRS)(
  "the same when its newest record was torn after %i commits, and ours after %i bytes",
  (theirs, taken) => {
    for (const cut of [0, MARK_AT, MARK_AT + 4, ROOT_BYTES / 2, ROOT_BYTES]) {
      const { disk, file } = torn(1, taken)
      const other = volume(file)
      for (let i = 1; i <= theirs; i++) {
        put(other.store, "/d", i)
        expectSync(other.store)
        expectSaved(file, "/d", i)
      }
      // The next commit after opening the file again always writes a root record.
      expect(other.disk.isStillMine()).toBe(true)
      tearRoots(file, cut)
      put(other.store, "/e", 5)
      // When all of it is there although the write threw, a second try can find that.
      const answer = other.store.sync()
      if (answer === 0) {
        expect(cut).toBe(ROOT_BYTES)
        expect(other.disk.isRefused).toBe(false)
        expectSaved(file, "/e", 5)
      } else expect(answer).toBe(-Errno.NOSPC)
      file.write = MemoryFile.prototype.write

      expect(disk.isStillMine()).toBe(false)
      const last = volume(file)
      expect([valueOf(last.store, "/a"), valueOf(last.store, "/d")]).toEqual([1, theirs])
      expect(checkDisk(last.store, last.disk)).toEqual([])
    }
  },
)

test.each([0, MARK_AT, ROOT_BYTES / 2])(
  "two tabs whose root records are torn in turn, the first one after %i bytes, leave a whole one",
  (taken) => {
    const file = new MemoryFile()
    const first = volume(file)
    for (let i = 1; i <= 12; i++) {
      put(first.store, "/a", i)
      expectSync(first.store)
    }
    let one = volume(file)
    let two = volume(file)
    const back = (it: Volume): Volume => (it.disk.isStillMine() ? it : volume(file))
    const tears = (it: Volume, bytes: number): void => {
      tearRoots(file, bytes)
      // Fails when an earlier write was refused, and then that change is still waiting.
      const handle = createFile(it.store, it.disk, `/x${bytes}`)
      if (handle !== undefined) expect(it.store.close(handle)).toBe(0)
      expectSync(it.store, -Errno.NOSPC)
      file.write = MemoryFile.prototype.write
      expect(readRoots(file).length).toBeGreaterThan(0)
      opensWith(file, [12, -Errno.NOENT, -Errno.NOENT])
    }
    for (let turn = 0; turn < 4; turn++) {
      tears(one, taken)
      // It comes back and goes again, and what was torn may be whole again. The other one waits until its record is old enough.
      one = back(one)
      file.write = (from, options) => {
        const old = file.bytesAt(options.at, from.length)
        if (options.at < PLACES && from.some((byte, i) => byte !== old[i]))
          throw new HandleLost("ended")
        return MemoryFile.prototype.write.call(file, from, options)
      }
      one.disk.save()
      file.write = MemoryFile.prototype.write
      for (let i = 0; i < 5; i++) {
        two = back(two)
        two.disk.save()
      }
      tears(two, MARK_AT)
      one = back(one)
      tears(one, ROOT_BYTES / 2)
      one = back(one)
    }
    put(one.store, "/c", 3)
    expectSync(one.store)
    opensWith(file, [12, -Errno.NOENT, 3])
  },
)

test.each([1, 2])(
  "a file that ends while its root records are looked at is still ours the next time: after %i commits",
  (commits) => {
    for (const taken of [0, ROOT_BYTES]) {
      for (let end = 1; end <= 2; end++) {
        const it = torn(commits, taken)
        const { disk, file } = it
        let reads = 0
        file.read = (into, options) => {
          if (++reads === end) throw new HandleLost("ended")
          return MemoryFile.prototype.read.call(file, into, options)
        }
        expect(() => disk.isStillMine()).toThrow(HandleLost)
        file.read = MemoryFile.prototype.read
        goesOn(it, commits)
      }
    }
  },
)

// ---- The older record leads to nothing ----

/** Two trees one after the other. When only the newest root record leads to the second one, the first one is damaged. */
function withoutOlder(): MemoryFile {
  const file = new MemoryFile()
  const { store, disk } = volume(file)
  disk.checkpointAt = 0
  for (let i = 1; i <= 60; i++) {
    put(store, "/a", 7)
    put(store, `/n${i}`, i)
    expectSync(store)
    while (disk.step()) {}
    const [newest, older] = readRoots(file)
    if (!older || leadsToSame(newest!, older) || older[R.TREE] === 0) continue
    file.data.fill(0xff, older[R.TREE]! * PAGE, (older[R.TREE]! + 1) * PAGE)
    file.flush()
    return file
  }
  throw new Error("both records always lead to the same tree")
}

test.each(COMMITS)(
  "without an older record that leads to a tree, the newest one stays until another is whole: after %i commits",
  (commits) => {
    const file = withoutOlder()
    let { store, disk } = volume(file)
    expect(valueOf(store, "/a")).toBe(7)
    for (let i = 1; i <= commits; i++) {
      put(store, "/b", i)
      expectSync(store)
    }
    for (let turn = 0; turn < 4; turn++) {
      const value = 3 + turn
      put(store, "/c", value)
      tearRoots(file)
      // A previous commit can leave an up-to-date root, so a sync may need no root write.
      for (let i = 0; i < 3; i++) {
        const answer = store.sync()
        expect(answer).toBe(disk.isRefused ? -Errno.NOSPC : 0)
        if (answer === 0) expectSaved(file, "/c", value)
      }
      file.write = MemoryFile.prototype.write
      const after = volume(file.crashed(() => true))
      expect(valueOf(after.store, "/a")).toBe(7)
      if (commits > 0) expect(valueOf(after.store, "/b")).toBe(commits)
      expect(checkDisk(after.store, after.disk)).toEqual([])
      if (!disk.isStillMine()) ({ store, disk } = volume(file))
    }
    put(store, "/c", 8)
    expectSync(store)
    expectSaved(file, "/c", 8)
  },
)
