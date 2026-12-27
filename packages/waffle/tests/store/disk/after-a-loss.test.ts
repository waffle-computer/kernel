import { afterAll, expect, test } from "bun:test"
import { PAGE, StoreErrno as Errno } from "../../kernel/core.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { HandleLost, Unreadable } from "../../../store/disk/disk-file.ts"
import { R, readRoots } from "../../../store/disk/root.ts"
import { SEGMENT } from "../../../store/disk/space.ts"
import { badAt } from "../bad-file.ts"
import {
  filled,
  foldersIn,
  type How,
  HURT,
  isAgreed,
  leavesOf,
  pathsIn,
  save,
  settle,
  SIZES,
  VALUE,
  type Volume,
  within,
  writeTree,
  writtenOver,
} from "../leaves.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"
import { put, valueOf } from "../one-value.ts"

await chooseForFile(afterAll)

/**
 * A commit is missing in the middle of the log, so the volume goes on from the one before it, in a log of its own. For some flushes only
 * the newest root record leads there. A start goes by the older one, which leads to the gap. These volumes have a bad node too.
 */
const HANG_MS = 120_000
const [THIRD, FOURTH] = [2, 3]
const WAYS = Object.keys(HURT) as How[]

/** Both records lead to one tree. The log after it changes a file in the fourth node. */
function changed(): Volume & { readonly file4: number } {
  const volume = filled()
  settle(volume)
  const [file4] = within(volume, FOURTH) as [number]
  put(volume.store, volume.paths.get(file4)!, VALUE)
  save(volume.store)
  return { ...volume, file4 }
}
/** The disk without the commit that `work` begins with. */
function withoutNext({ disk, file }: Volume, work: () => void): MemoryFile {
  const { segment, at } = disk.log.place
  work()
  const left = new MemoryFile(file)
  left.data[segment * SEGMENT + at + 40]! ^= 1
  return left
}
function lostOne(volume: Volume): MemoryFile {
  return withoutNext(volume, () => {
    save(volume.store)
    save(volume.store)
  })
}
/** The page is loaded again, and hears of the loss. */
function again(volume: Volume, file: MemoryFile): Volume {
  const next = { ...volume, file, ...mounted(file, SIZES) }
  expect(next.disk.loss).toBeDefined()
  return next
}
const newPath = (i: number): string => `/new${i}`
function saveNew({ store }: Volume, count: number): string[] {
  const paths = Array.from({ length: count }, (_, i) => newPath(i))
  for (const path of paths) {
    put(store, path, VALUE)
    expect(store.sync()).toBe(0)
  }
  return paths
}
const wrongOf = ({ store }: Volume, paths: Iterable<string>): string[] =>
  Array.from(paths).filter((path) => valueOf(store, path) !== VALUE)
const wrongIn = (volume: Volume): string[] => wrongOf(volume, volume.paths.values())
const nodeOf = ({ disk }: Volume, file: number): number =>
  leavesOf(disk).find(({ files }) => files.includes(file))!.block

test.each(WAYS.flatMap((how) => [1, 3, 4, 5].map((saves) => [how, saves] as const)))(
  "with a node that is %s, the next page has what was saved after a loss, %i times",
  (how, saves) => {
    const volume = changed()
    const { block } = leavesOf(volume.disk)[THIRD]!
    const lacks = pathsIn(volume, foldersIn(volume, block))
    const first = again(volume, HURT[how](lostOne(volume), block))
    expect(wrongIn(first)).toEqual(lacks)
    const saved = saveNew(first, saves)
    const next = again(volume, first.file)
    expect(wrongOf(next, saved)).toEqual([])
    expect(wrongIn(next)).toEqual(lacks)
  },
  HANG_MS,
)

test("with a bad node, a second loss takes only what was saved after it", () => {
  const volume = changed()
  const { block } = leavesOf(volume.disk)[THIRD]!
  const first = again(volume, writtenOver(lostOne(volume), block))
  const [saved] = saveNew(first, 1)
  const next = again(
    volume,
    withoutNext(first, () => saveNew(first, 3)),
  )
  expect(isAgreed(next)).toBe(false)
  expect(wrongOf(next, [saved!, newPath(1)])).toEqual([newPath(1)])
})

test("a node that can't be read for some time after a loss still has its files later", () => {
  const volume = changed()
  const { block } = leavesOf(volume.disk)[THIRD]!
  const file = badAt(lostOne(volume), block)
  const saved = saveNew(again(volume, file), 1)
  settle(again(volume, file))
  expect(file.bad).toBe(block)
  file.bad = -1
  const next = again(volume, file)
  expect(wrongOf(next, saved).concat(wrongIn(next))).toEqual([])
})

/** The newest record leads past the loss, and its tree has a node that the older one doesn't have. */
function pastLoss(isForgotten: boolean) {
  const volume = changed()
  const older = nodeOf(volume, volume.file4)
  const first = again(volume, lostOne(volume))
  if (isForgotten) first.disk.forgetLoss()
  const saved = saveNew(first, 1)
  expect(isAgreed(first)).toBe(false)
  const block = nodeOf(first, volume.file4)
  expect(block).not.toBe(older)
  return { first, saved, block }
}
test("after a loss, a node of the newest tree that can't be read costs only its own files, and only as long as that is so", () => {
  const { first, saved, block } = pastLoss(false)
  const file = badAt(first.file, block)
  const next = again(first, file)
  expect(wrongOf(next, saved)).toEqual([])
  expect(wrongIn(next)).toEqual(pathsIn(first, foldersIn(first, block)))
  settle(next)
  expect(file.bad).toBe(block)
  file.bad = -1
  const last = again(first, file)
  expect(wrongOf(last, saved).concat(wrongIn(last))).toEqual([])
})
test("what was saved after a loss stays with one node damaged in both trees, and another one that can't be read in the newest", () => {
  const { first, saved, block } = pastLoss(false)
  const damaged = leavesOf(first.disk)[THIRD]!.block
  const file = badAt(writtenOver(new MemoryFile(first.file), damaged), block)
  const next = again(first, file)
  expect(wrongOf(next, saved)).toEqual([])
  put(next.store, "/later", VALUE)
  expect(next.store.sync()).toBe(0)
  file.bad = -1
  const last = again(first, file)
  expect(wrongOf(last, saved.concat("/later"))).toEqual([])
  expect(wrongIn(last)).toEqual(pathsIn(first, foldersIn(first, damaged)))
})
test.each([false, true])(
  "a start that goes back behind what was saved after a loss tells of it (the page had forgotten the first one: %p)",
  (isForgotten) => {
    const { first, saved, block } = pastLoss(isForgotten)
    const whole = mounted(new MemoryFile(first.file), SIZES)
    expect(whole.disk.loss === undefined).toBe(isForgotten)
    const next = again(first, writtenOver(new MemoryFile(first.file), block))
    expect(saved.map((path) => valueOf(next.store, path))).toEqual([-Errno.NOENT])
    expect(wrongIn(next)).toEqual([])
  },
)

/** The newest record leads to a new tree, in the same log. The older one doesn't have this node of it. */
function betweenTrees() {
  const volume = changed()
  const older = nodeOf(volume, volume.file4)
  writeTree(volume)
  const block = nodeOf(volume, volume.file4)
  expect(block).not.toBe(older)
  return { volume, block }
}
test("when both trees lead to the loss, a node that can't be read in one of them costs nothing", () => {
  const { volume, block } = betweenTrees()
  const file = badAt(lostOne(volume), block)
  const first = again(volume, file)
  expect(isAgreed(first)).toBe(false)
  expect(wrongIn(first)).toEqual([])
  const next = again(volume, file)
  expect(wrongOf(next, saveNew(next, 1)).concat(wrongIn(next))).toEqual([])
})
/** The block of the tree that a root record leads to. Without it, nothing can be opened from there. */
const topOf = (file: MemoryFile, record: "newest" | "older"): number => {
  const [newest, older] = readRoots(file)
  return (record === "newest" ? newest! : older!)[R.TREE]!
}
test.each(["newest", "older"] as const)(
  "when both trees lead to the loss, the volume opens without the %s one, and has everything",
  (record) => {
    const { volume } = betweenTrees()
    const left = lostOne(volume)
    const file = badAt(left, topOf(left, record))
    expect(wrongIn(again(volume, file))).toEqual([])
    const saved = saveNew(again(volume, file), 1)
    const next = again(volume, file)
    expect(wrongOf(next, saved).concat(wrongIn(next))).toEqual([])
  },
)
test("a volume waits for the newest tree when only that one leads to what was saved after a loss", () => {
  const { first, saved } = pastLoss(false)
  const file = badAt(first.file, topOf(first.file, "newest"))
  expect(() => mounted(file, SIZES)).toThrow(Unreadable)
  file.bad = -1
  expect(wrongOf(again(first, file), saved)).toEqual([])
})
test.each(WAYS)(
  "when both trees lead to the loss, a node that is %s in both costs its files",
  (how) => {
    const { volume } = betweenTrees()
    const { block } = leavesOf(volume.disk)[THIRD]!
    const first = again(volume, HURT[how](lostOne(volume), block))
    expect(isAgreed(first)).toBe(false)
    expect(wrongIn(first)).toEqual(pathsIn(volume, foldersIn(volume, block)))
  },
)
test.each(WAYS)(
  "nothing is lost of a commit that is missing before the newest tree, with a node that is %s in both",
  (how) => {
    const volume = changed()
    const { block } = leavesOf(volume.disk)[THIRD]!
    let saved: string[] = []
    const file = withoutNext(volume, () => {
      saved = saveNew(volume, 3)
      writeTree(volume)
    })
    const next = { ...volume, file, ...mounted(HURT[how](file, block), SIZES) }
    expect(next.disk.loss).toBeUndefined()
    expect(wrongOf(next, saved)).toEqual([])
    expect(wrongIn(next)).toEqual(pathsIn(volume, foldersIn(volume, block)))
  },
)

/** The next change of a root record gets only half way, and then the tab has ended. */
function endInRecord(file: MemoryFile, work: () => void): void {
  let isCut = false
  file.write = (bytes, options) => {
    const old = file.bytesAt(options.at, bytes.length)
    const isNew = options.at < 2 * PAGE && bytes.some((byte, i) => byte !== old[i])
    if (isCut || !isNew) return MemoryFile.prototype.write.call(file, bytes, options)
    isCut = true
    MemoryFile.prototype.write.call(file, bytes.subarray(0, bytes.length / 2), options)
    throw new HandleLost("the tab has ended")
  }
  work()
  file.write = MemoryFile.prototype.write
  expect(isCut).toBe(true)
}
test("when only the newest record tells of a loss, and its tree is new, a first save that ends in the middle doesn't hide that", () => {
  const volume = changed()
  const from = volume.disk.log.place
  writeTree(volume, () => save(volume.store))
  const to = volume.disk.log.place
  const [newest, older] = readRoots(volume.file) as [Int32Array, Int32Array]
  expect(newest[R.LOG_SAVED]).toBeGreaterThan(newest[R.LOG_GROUP]!)
  expect(older[R.LOG_SAVED]).toBeLessThanOrEqual(newest[R.LOG_GROUP]!)
  const file = new MemoryFile(volume.file)
  // All commits since that tree are missing, and nothing after them is left.
  expect(to.segment).toBe(from.segment)
  file.data.fill(0, from.segment * SEGMENT + from.at, to.segment * SEGMENT + to.at)
  const { store } = again(volume, file)
  endInRecord(file, () => {
    put(store, newPath(0), VALUE)
    store.sync()
  })
  again(volume, file)
})
