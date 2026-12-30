/** What is set aside for a full device never goes over what the log has saved, whatever the device has refused before. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { check } from "../../kernel/audit/store.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { afterCut, filled, oldIn, setAside, SparseFile, without } from "../full-device.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

const HANG_MS = 60_000

/** A device with a passing error, or one that needs room for each change, because it writes that to a new place. */
class MoodyFile extends SparseFile {
  /** So many of the next writes are refused, also where something was before. */
  refuses = 0
  error = "QuotaExceededError"
  override write(from: Uint8Array, options: { at: number }): number {
    if (this.refuses === 0) return super.write(from, options)
    this.refuses--
    throw new DOMException("not now", this.error)
  }
}
/** Sets all aside, and answers where in the log's own segment zeros went. */
function zerosInLog(file: SparseFile, disk: SharedDisk): number[] {
  const writes = spyOn(file, "write")
  setAside(disk)
  const blocks = writes.mock.calls
    .filter(([from]) => from.every((byte) => byte === 0))
    .map(([, { at }]) => at / PAGE - disk.log.place.segment * SEGMENT_BLOCKS)
  writes.mockRestore()
  return blocks.filter((block) => block >= 0 && block < SEGMENT_BLOCKS)
}

const REFUSALS = [1, 2, 3, 6].flatMap((refuses) => [
  { refuses, error: "QuotaExceededError" },
  { refuses, error: "UnknownError" },
])
test.each(REFUSALS)(
  "$refuses refused writes with $error leave everything there that was saved",
  ({ refuses, error }) => {
    const file = new MoodyFile()
    const { store, disk } = filled(file)
    Object.assign(file, { refuses, error })
    expect(store.unlink("/old0")).toBe(0)
    store.sync()
    file.refuses = 0
    expect(store.sync()).toBe(0)
    expect(disk.lacksAside).toBe(true)
    const saved = disk.log.place.at / PAGE
    expect(Math.min(...zerosInLog(file, disk))).toBeGreaterThanOrEqual(saved)
    expect(check(store).concat(checkDisk(store, disk))).toEqual([])
    expect(oldIn(afterCut(file))).toEqual(without(1))
  },
  HANG_MS,
)
test(
  "a log whose own blocks are not known to have room is not written over either",
  () => {
    const file = new SparseFile()
    const { store, disk } = filled(file)
    const { segment, at } = disk.log.place
    for (let block = 0; block < SEGMENT_BLOCKS; block++)
      disk.space.written.delete(segment * SEGMENT_BLOCKS + block)
    disk.space.marked.delete(segment)
    expect(disk.lacksAside).toBe(true)
    expect(Math.min(...zerosInLog(file, disk))).toBe(at / PAGE)
    expect(disk.lacksAside).toBe(false)
    expect(check(store).concat(checkDisk(store, disk))).toEqual([])
    expect(oldIn(afterCut(file))).toEqual(without(0))
  },
  HANG_MS,
)
test(
  "after a refused write, only the log's blocks from there on may have no room",
  () => {
    const file = new MoodyFile()
    const { store, disk } = filled(file)
    const { segment, at } = disk.log.place
    file.refuses = Infinity
    expect(store.unlink("/old0")).toBe(0)
    expect(store.sync()).not.toBe(0)
    const known = Array.from({ length: SEGMENT_BLOCKS }, (_, i) => i).filter((block) =>
      disk.space.written.has(segment * SEGMENT_BLOCKS + block),
    )
    expect(known).toEqual(Array.from({ length: at / PAGE }, (_, i) => i))
  },
  HANG_MS,
)
