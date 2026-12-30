import { afterAll, expect, test } from "bun:test"
import { newStat, Errno } from "../../../kernel/tables/files.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { R, readRoots } from "../../../store/disk/root.ts"
import { SEGMENT } from "../../../store/disk/space.ts"
import { SIZES, VALUE, writeTree, writtenOver } from "../leaves.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted } from "../mounted.ts"
import { put, valueOf } from "../one-value.ts"
import { GAP, hurt, JOINED, STATES, TOLD, Way, wayOf, withRoom } from "../two-ways.ts"
await chooseForFile(afterAll)

/**
 * Only the older root record leads to a tree that opens. So the first save goes over the newest one, and that can be the only record that
 * tells of missing commits. A page can end in the middle of that write, or the device takes only a part of it.
 */
const HANG_MS = 120_000
const ROOT_BYTES = 128
const CUTS = Array.from({ length: ROOT_BYTES + 1 }, (_, taken) => taken)

const withoutTree = (state: typeof TOLD): MemoryFile => hurt(STATES[state](), ["newest top"], [])
/** Only the newest record says that the last commit was saved, and what that has written didn't get to the disk. */
function withoutContents(): MemoryFile {
  const { volume } = withRoom()
  writeTree(volume)
  const file = new MemoryFile(volume.file)
  const [newest] = readRoots(file) as [Int32Array]
  const { segment, at, group } = volume.disk.log.place
  // That record came with one more commit.
  expect([newest[R.LOG_SAVED], at >= PAGE]).toEqual([group - 1, true])
  file.data.fill(0, segment * SEGMENT + at - PAGE, segment * SEGMENT + at)
  const { store, disk } = mounted(new MemoryFile(file), SIZES)
  const stat = newStat()
  expect([disk.log.group, store.stat("/other", true, stat)]).toEqual([group - 1, 0])
  return [disk.index.blockOf(stat.ino, 0), newest[R.TREE]!].reduce(writtenOver, file)
}

/** A page changes a file, and of its first root record only so many bytes get to the disk. */
function cutOff(file: MemoryFile, taken: number): void {
  const { store } = mounted(file, SIZES)
  file.write = (from, options) => {
    expect(options.at).toBeLessThanOrEqual(PAGE)
    MemoryFile.prototype.write.call(file, from.subarray(0, taken), options)
    throw new DOMException("no more room", "QuotaExceededError")
  }
  put(store, "/later", VALUE)
  expect(store.sync()).toBeLessThan(0)
  file.write = MemoryFile.prototype.write
}
const sinceOf = ({ disk }: Mounted): string | undefined => disk.loss?.since.join()

const LOSSES: Record<string, () => MemoryFile> = {
  "only the newest record tells of it": () => withoutTree(TOLD),
  "a later commit tells of it too": () => withoutTree(GAP),
  "it is what the last commit has written": withoutContents,
}
test.each(Object.entries(LOSSES))(
  "wherever the first record after a loss is cut off, the next start tells of the same loss (%s)",
  (_, make) => {
    const file = make()
    expect(wayOf(new MemoryFile(file), true)).toBe(Way.OLDER)
    const since = sinceOf(mounted(new MemoryFile(file), SIZES))
    for (const taken of CUTS) {
      const now = new MemoryFile(file)
      cutOff(now, taken)
      expect([taken, sinceOf(mounted(new MemoryFile(now), SIZES))]).toEqual([taken, since])
      // Once more, with parts of three records.
      cutOff(now, ROOT_BYTES / 2)
      const next = mounted(now, SIZES)
      expect([taken, sinceOf(next)]).toEqual([taken, since])
      put(next.store, "/last", VALUE)
      expect(next.store.sync()).toBe(0)
      const last = mounted(now, SIZES)
      expect([sinceOf(last), valueOf(last.store, "/last")]).toEqual([since, VALUE])
    }
  },
  HANG_MS,
)

test(
  "without a loss, no start tells of one after a record that was cut off",
  () => {
    const file = withoutTree(JOINED)
    for (const taken of CUTS) {
      const now = new MemoryFile(file)
      cutOff(now, taken)
      const next = mounted(now, SIZES)
      expect([taken, next.disk.loss, valueOf(next.store, "/later")]).toEqual([
        taken,
        undefined,
        -Errno.NOENT,
      ])
    }
  },
  HANG_MS,
)

test("whatever number is left in a damaged record, the volume goes on after the loss that it tells of", () => {
  const { file, at } = STATES[JOINED]()
  file.write(new Uint8Array([0xff, 0xff, 0xff, 0x7f]), {
    at: at["newest record"] * PAGE + R.LOG_SAVED * Int32Array.BYTES_PER_ELEMENT,
  })
  file.flush()
  const { store, disk } = mounted(file, SIZES)
  expect([disk.loss !== undefined, disk.volume.highest]).toEqual([true, disk.log.group + 1])
  put(store, "/later", VALUE)
  expect(store.sync()).toBe(0)
  const next = mounted(file, SIZES)
  expect([next.disk.loss !== undefined, valueOf(next.store, "/later")]).toEqual([true, VALUE])
})

test.each(["log", "contents"])(
  "a torn record confirms the last save, with missing %s",
  (missing) => {
    const file = new MemoryFile()
    const { store, disk } = mounted(file, SIZES)
    // Lose a whole save after a good one, or just the contents of the very first save.
    if (missing === "log") {
      expect(put(store, "/a", VALUE)).toBe(PAGE)
      expect(store.sync()).toBe(0)
    }
    const since = disk.index.latest.slice()
    const { segment, at } = disk.log.place
    expect(put(store, "/b", VALUE)).toBe(PAGE)
    expect(store.sync()).toBe(0)
    const stat = newStat()
    expect(store.stat("/b", true, stat)).toBe(0)
    const block =
      missing === "log" ? (segment * SEGMENT + at) / PAGE : disk.index.blockOf(stat.ino, 0)

    // Only the first half of the next mount's mark reaches the disk.
    const left = new MemoryFile(file)
    expect(mounted(file, SIZES).store.sync()).toBe(0)
    const [newest, older] = readRoots(file) as [Int32Array, Int32Array]
    expect(newest[R.LOG_SAVED]).toBe(disk.log.group)
    if (missing === "contents") expect(newest[R.LOG_SAVED]).toBe(older[R.LOG_SAVED]! + 1)
    left.write(new Uint8Array(newest.buffer, 0, ROOT_BYTES / 2), {
      at: (newest[R.GENERATION]! & 1) * PAGE,
    })
    expect(readRoots(left)).toHaveLength(1)
    const next = mounted(writtenOver(left, block), SIZES)
    expect(next.disk.loss?.since).toEqual(since)
    expect(next.store.stat("/b", true, stat)).toBe(missing === "log" ? -Errno.NOENT : 0)
  },
)
