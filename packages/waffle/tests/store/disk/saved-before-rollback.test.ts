import { afterAll, expect, test } from "bun:test"
import { newStat, Errno } from "../../../kernel/tables/files.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { Outdated } from "../../../store/disk/damage.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { R, readRoots } from "../../../store/disk/root.ts"
import { SEGMENT, SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { SIZES } from "../disk-day.ts"
import { HesitatingFile } from "../hesitating-file.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted, type Mounted } from "../mounted.ts"
import { put, valueOf } from "../one-value.ts"
import { Recorder } from "../recorder.ts"
import { UnreadFile } from "../unread-file.ts"

await chooseForFile(afterAll)

const [OLD, GOOD, BAD] = [1, 2, 3]
function blockOf({ store, disk }: Mounted, path: string): number {
  const stat = newStat()
  expect(store.stat(path, true, stat)).toBe(0)
  return disk.index.blockOf(stat.ino, 0)
}

/** The last saved commit changed two files. A block of one of them never reached the disk. */
function saved(earlier = 3 * APART) {
  const file = new MemoryFile()
  const first = mounted(file, SIZES)
  const { store, disk } = first
  for (let i = 0; i < earlier; i++) {
    expect(put(store, "/good", OLD)).toBe(PAGE)
    expect(store.sync()).toBe(0)
  }
  expect(put(store, "/good", GOOD)).toBe(PAGE)
  expect(put(store, "/bad", BAD)).toBe(PAGE)
  expect(store.sync()).toBe(0)
  const { group, segment, at } = disk.log.place
  const bad = blockOf(first, "/bad")
  return { first, file, bad, group, next: segment * SEGMENT + at }
}

const isZero = (byte: number): boolean => byte === 0

function wipeOf(device: Recorder, next: number): number {
  const wipe = device.steps.findIndex((writes) =>
    writes.some(({ at, bytes }) => at === next && bytes.every(isZero)),
  )
  expect(wipe).toBeGreaterThanOrEqual(0)
  return wipe
}

/** Only the log of the following commit proves that the previous flush returned. */
function cutAtWipe({ file, bad, group, next }: ReturnType<typeof saved>): void {
  file.write(new Uint8Array(PAGE), { at: bad * PAGE })
  expect(readRoots(file).every((root) => root[R.LOG_SAVED]! < group)).toBe(true)
  const device = new UnreadFile(file)
  device.unread.set(bad, Infinity)
  const { store, disk } = mounted(device, SIZES)
  expect([disk.log.group, disk.loss, valueOf(store, "/good")]).toEqual([group, undefined, GOOD])
  expect(put(store, "/more", GOOD)).toBe(PAGE)
  expect(store.sync()).toBe(0)

  // The wipe arrives, but the last few flushes before it may all be missing.
  const wipe = wipeOf(device, next)
  const left = device.after(
    (step, write) => step < wipe - APART || (step === wipe && write.at === next),
  )
  const after = mounted(left, SIZES)
  expect([after.disk.log.group, valueOf(after.store, "/good"), Boolean(after.disk.loss)]).toEqual([
    group,
    GOOD,
    true,
  ])
  const records = readRoots(left)
  expect(records).toHaveLength(2)
  expect(records.every((root) => root[R.LOG_SAVED]! >= group)).toBe(true)
  expect(valueOf(mounted(device, SIZES).store, "/more")).toBe(GOOD)
}

function withSkippedCommit(volume = saved()) {
  // The log arrived, but a block of each of the last two commits did not.
  const { first, file } = volume
  expect(put(first.store, "/later", BAD)).toBe(PAGE)
  expect(first.store.sync()).toBe(0)
  file.write(new Uint8Array(PAGE), { at: blockOf(first, "/later") * PAGE })
  return volume
}

test("a cut while clearing a skipped commit keeps the saved one before it", () => {
  cutAtWipe(withSkippedCommit())
})

test("both records must confirm even the first save before the second is cleared", () => {
  cutAtWipe(withSkippedCommit(saved(0)))
})

test("the cleared log entry survives a power cut before a new commit reuses its place", () => {
  const { file, next } = withSkippedCommit()
  const device = new Recorder(file)
  const { store } = mounted(device, SIZES)
  expect(put(store, "/more", GOOD)).toBe(PAGE)
  expect(store.sync()).toBe(0)
  const wipe = wipeOf(device, next)
  const reuse = device.steps.findIndex((writes) =>
    writes.some(({ at, bytes }) => at === next && !bytes.every(isZero)),
  )
  expect(reuse - wipe).toBeGreaterThan(APART)
})

class RefusedWipe extends MemoryFile {
  refusedAt: number | undefined
  override write(bytes: Uint8Array, options: { at: number }): number {
    if (options.at === this.refusedAt && bytes.every(isZero))
      throw new DOMException("write failed", "UnknownError")
    return super.write(bytes, options)
  }
}

test("a sync retries a refused wipe even after the mark was flushed", () => {
  const { file, next } = withSkippedCommit()
  const device = new RefusedWipe(file)
  const { store } = mounted(device, SIZES)
  device.refusedAt = next
  expect(store.sync()).toBe(-Errno.IO)
  expect(device.bytesAt(next, PAGE).every(isZero)).toBe(false)
  device.refusedAt = undefined
  expect(store.sync()).toBe(0)
  expect(device.bytesAt(next, PAGE).every(isZero)).toBe(true)
})

test("the first chunk alone of a skipped commit also proves the previous save", () => {
  // One block remains in this segment. The second chunk never reaches the next segment.
  const volume = saved(SEGMENT_BLOCKS - 2)
  const { first, file } = volume
  const { store, disk } = first
  const { segment, at } = disk.log.place
  expect(at).toBe(SEGMENT - PAGE)
  for (const path of ["/left", "/right"]) expect(store.symlink("x".repeat(3000), path)).toBe(0)
  expect(store.sync()).toBe(0)
  const end = disk.log.place
  expect(end.segment).not.toBe(segment)
  file.write(new Uint8Array(end.at), { at: end.segment * SEGMENT })
  cutAtWipe(volume)
})

test("a newer record that comes back before the first save keeps its commit intact", () => {
  const { file, bad, group } = saved()
  expect(mounted(file, SIZES).store.sync()).toBe(0)
  const [newest, older] = readRoots(file) as [Int32Array, Int32Array]
  expect([newest[R.LOG_SAVED], older[R.LOG_SAVED]! < group]).toEqual([group, true])
  file.write(new Uint8Array(PAGE), { at: bad * PAGE })
  const device = new HesitatingFile(file)
  device.place = newest[R.GENERATION]! & 1
  const { store, disk } = mounted(device, SIZES)
  expect([disk.log.group, valueOf(store, "/good")]).toEqual([group - 1, OLD])
  disk.step()
  device.givenAt = 1
  expect(put(store, "/more", GOOD)).toBe(PAGE)
  expect(() => store.sync()).toThrow(Outdated)
  const after = mounted(device, SIZES)
  expect(valueOf(after.store, "/good")).toBe(GOOD)
  expect(valueOf(after.store, "/more")).toBe(-Errno.NOENT)
  expect(after.disk.loss).toBeDefined()
})

test("an idle mount leaves the next log block alone until it can check the unread record", () => {
  const { file, next } = saved()
  const [newest] = readRoots(file) as [Int32Array]
  const device = new UnreadFile(file)
  device.unread.set(newest[R.GENERATION]! & 1, Infinity)
  const { disk, store } = mounted(device, SIZES)
  expect(disk.volume.doubt).toBeDefined()
  expect(disk.step()).toBe(true)
  expect(device.steps.flat().some(({ at }) => at === next)).toBe(false)
  device.unread.clear()
  expect(() => store.sync()).toThrow(Outdated)
  expect(device.steps.flat().some(({ at }) => at === next)).toBe(false)
})
