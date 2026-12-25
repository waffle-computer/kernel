import { expect, test } from "bun:test"
import {
  checksum,
  layoutOf,
  PAGE,
  type StoreSizes as Sizes,
  SharedStore,
  StoreErrno as Errno,
  OpenFlag,
  ROOT_INO,
} from "../../kernel/core.ts"
import { Trouble, type VolumeError } from "../../../store/disk/damage.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { R, readRoot } from "../../../store/disk/root.ts"
import { SEGMENT } from "../../../store/disk/space.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../memory-file.ts"

const SIZES: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
function volume(file: MemoryFile): { store: SharedStore; disk: ReturnType<typeof openVolume> } {
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, 9, file)
  const store = new SharedStore(memory, at, 1)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  return { store, disk }
}
function put(store: SharedStore, path: string, value: number, pages = 3): void {
  const h = store.open(ROOT_INO, path, NEW, 0o644)
  expect(h).toBeGreaterThan(0)
  expect(store.write(h, new Uint8Array(pages * PAGE).fill(value), 0)).toBe(pages * PAGE)
  store.close(h)
}
/** The value a file is filled with, or what is wrong with it. */
function valueOf(store: SharedStore, path: string, pages = 3): number | string {
  const h = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (h < 0) return h === -Errno.NOENT ? "none" : `open ${h}`
  const into = new Uint8Array(pages * PAGE)
  const n = store.read(h, into, 0)
  store.close(h)
  if (n !== into.length) return `read ${n}`
  return into.every((b) => b === into[0]) ? into[0]! : "mixed"
}
function random(seed: number): (below: number) => number {
  let x = seed
  return (below) => {
    x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0
    return ((((x ^ (x >>> 13)) >>> 0) / 2 ** 32) * below) | 0
  }
}

/** What was there is written once more, the new owner's record gets old enough, and then comes the commit. */
const FLUSHES = 1 + APART + 1
/** One in so many sectors is lost. With half of them gone hardly any commit counts, and with nearly all there each does. */
const LOSSES = [2, 40]
/** What the power leaves behind for each seed when it goes at one of the flushes of a mount that builds on such a commit. */
function cutsAfterKill(seeds: readonly number[]): MemoryFile[] {
  const file = new MemoryFile()
  // The first two records of a volume are equally young, so its second owner flushes more often than any later one.
  const start = volume(file)
  put(start.store, "/a", 0)
  expect(start.store.sync()).toBe(0)
  const first = volume(file)
  put(first.store, "/a", 1)
  expect(first.store.sync()).toBe(0)
  put(first.store, "/a", 2)
  // The Worker is gone just before this flush. The operating system still has what was written.
  file.flush = () => {
    throw new Error("killed")
  }
  first.store.sync()
  file.flush = MemoryFile.prototype.flush
  const second = volume(file)
  expect(valueOf(second.store, "/a")).toBe(2)
  put(second.store, "/b", 3)
  const cuts: MemoryFile[] = []
  let flushes = 0
  file.flush = () => {
    for (const seed of seeds.filter((seed) => seed % FLUSHES === flushes)) {
      const r = random(seed)
      const loss = LOSSES[r(LOSSES.length)]!
      cuts.push(file.crashed(() => r(loss) !== 0, r(2) === 0))
    }
    flushes++
    MemoryFile.prototype.flush.call(file)
  }
  expect([second.store.sync(), flushes]).toEqual([0, FLUSHES])
  return cuts
}

test("a commit that a killed Worker had written but not flushed is safe before the next mount builds on it", () => {
  const seen = new Set<string>()
  // Until the power goes, no seed changes anything. Only the marks of the owners are others each time.
  for (let from = 1; from <= 300; from += 30) {
    const cuts = cutsAfterKill(Array.from({ length: 30 }, (_, i) => from + i))
    expect(cuts.length).toBe(30)
    for (const cut of cuts) {
      const { store } = volume(cut)
      seen.add(`${valueOf(store, "/a")} ${valueOf(store, "/b")}`)
    }
  }
  expect(Array.from(seen).toSorted()).toEqual(["1 none", "2 3", "2 none"])
})

/** The simulator found this one and calls it `rejected-commit-comes-back`. */
test("a commit that a mount left out does not come back when the same contents are written again", () => {
  const file = new MemoryFile()
  const first = volume(file)
  put(first.store, "/b", 1)
  expect(first.store.sync()).toBe(0)
  const start = first.disk.log.place.segment * SEGMENT + first.disk.log.place.at
  const isLog = (sector: number): boolean => sector * 512 >= start && sector * 512 < start + PAGE
  /** The power goes at each flush of one sync in turn. What each leaves behind. */
  const cut = (
    from: MemoryFile,
    store: SharedStore,
    keep: (sector: number) => boolean,
  ): MemoryFile[] => {
    const left: MemoryFile[] = []
    from.flush = () => {
      left.push(from.crashed(keep))
      MemoryFile.prototype.flush.call(from)
    }
    store.sync()
    return left
  }
  expect(first.store.unlink(ROOT_INO, "/b")).toBe(0)
  put(first.store, "/a", 2)
  const [chunkOnly] = cut(file, first.store, isLog)
  const second = volume(chunkOnly!)
  expect([valueOf(second.store, "/a"), valueOf(second.store, "/b")]).toEqual(["none", 1])
  put(second.store, "/a", 2)
  const left = cut(chunkOnly!, second.store, (sector) => !isLog(sector))
  expect(left.length).toBeGreaterThan(0)
  for (const after of left) {
    const { store } = volume(after)
    expect([valueOf(store, "/a"), valueOf(store, "/b")]).toEqual(["none", 1])
  }
})

test("a damaged piece in the middle of the log is not taken for its end: the volume opens and says what is missing", () => {
  const file = new MemoryFile()
  const { store, disk } = volume(file)
  const starts: number[] = []
  for (let i = 1; i <= 5; i++) {
    starts.push(disk.log.place.segment * SEGMENT + disk.log.place.at)
    put(store, `/f${i}`, i)
    expect(store.sync()).toBe(0)
  }
  for (const [i, start] of starts.entries()) {
    const damaged = file.crashed(() => true)
    damaged.data[start + 40]! ^= 1
    const opened = volume(damaged)
    expect([1, 2, 3, 4, 5].map((n) => valueOf(opened.store, `/f${n}`))).toEqual(
      [1, 2, 3, 4, 5].map((n) => (n <= i ? n : "none")),
    )
    // Damage in the last commit looks like one that never arrived. Nobody can tell the two apart.
    if (i === 4) expect(opened.disk.loss).toBeUndefined()
    else expect([opened.disk.loss?.place.group, opened.disk.loss?.seen]).toEqual([i, 5])
  }
})

test("when the newest root is damaged later, the volume does not go back to an old state", () => {
  const file = new MemoryFile()
  const { store, disk } = volume(file)
  put(store, "/a", 1)
  expect(store.sync()).toBe(0)
  disk.checkpointAt = 0
  while (disk.checkpoints === 0) disk.step()
  disk.checkpointAt = 1 << 30
  for (let i = 2; i < 9; i++) {
    put(store, "/a", i)
    expect(store.sync()).toBe(0)
  }
  for (const slot of [0, PAGE]) {
    const damaged = file.crashed(() => true)
    damaged.data[slot + 60]! ^= 1
    expect(valueOf(volume(damaged).store, "/a")).toBe(8)
  }
})

test("a volume that was never finished is begun again, wherever that stopped", () => {
  const file = new MemoryFile()
  const states: MemoryFile[] = []
  file.flush = () => {
    for (let i = 0; i < 40; i++)
      states.push(file.crashed((sector) => (sector * 7 + i * 13) % 5 < i % 6))
    MemoryFile.prototype.flush.call(file)
  }
  const { store } = volume(file)
  states.push(file.crashed(() => true))
  put(store, "/a", 1)
  expect(store.sync()).toBe(0)
  put(store, "/a", 2)
  expect(store.sync()).toBe(0)
  const seen = new Set<string>()
  for (const state of states) {
    const again = volume(state)
    seen.add(String(valueOf(again.store, "/a")))
    put(again.store, "/b", 3)
    expect(again.store.sync()).toBe(0)
    expect(valueOf(volume(state.crashed(() => false)).store, "/b")).toBe(3)
  }
  expect(Array.from(seen).toSorted()).toEqual(["1", "2", "none"])
})

test("a volume of a version that is not known is refused, and not called damaged", () => {
  const file = new MemoryFile()
  const { store } = volume(file)
  put(store, "/a", 1)
  expect(store.sync()).toBe(0)
  const newer = file.crashed(() => true)
  const words = new Int32Array(newer.data.buffer, 0, 32)
  words[R.VERSION]!++
  words[31] = checksum(words, 0, 31, 1)
  let trouble: string | undefined
  try {
    volume(newer)
  } catch (error) {
    trouble = (error as VolumeError).trouble
  }
  expect(trouble).toBe(Trouble.UNKNOWN_VERSION)
})

test("each owner that writes or syncs leaves its mark once, and one that only reads does not", () => {
  const file = new MemoryFile()
  const markOf = (): string => String(readRoot(file)!.subarray(R.OWNER, R.OWNER + 2))
  const first = volume(file).store
  put(first, "/a", 1)
  expect(first.sync()).toBe(0)
  const marks = new Set([markOf()])
  for (let i = 0; i < 6; i++) {
    const { store, disk } = volume(file)
    disk.save()
    while (disk.step());
    valueOf(store, "/a")
    disk.save()
    expect(marks.has(markOf())).toBe(true)
    if (i % 3 === 0) continue
    if (i % 3 === 1) put(store, "/a", i)
    expect(store.sync()).toBe(0)
    expect(marks.has(markOf())).toBe(false)
    marks.add(markOf())
    expect(store.sync()).toBe(0)
    expect(marks.has(markOf())).toBe(true)
  }
  expect(marks.size).toBe(5)
})

test("a file of something else is refused and left alone", () => {
  const file = new MemoryFile()
  file.truncate(3 << 20)
  file.data.fill(7, 100, 3 << 20)
  file.flush()
  const before = file.data.slice()
  expect(() => volume(file)).toThrow()
  expect(Bun.hash(file.data)).toBe(Bun.hash(before))
})
