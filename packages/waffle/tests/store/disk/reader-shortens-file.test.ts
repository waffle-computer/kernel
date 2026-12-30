/** A hidden tab whose last save was refused, and another tab that only reads meanwhile. */
import { afterAll, expect, test } from "bun:test"
import { tellSeen } from "../../../store/disk/disk-hold.ts"
import { OpenFlag } from "../../../kernel/tables/files.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { liveDay, LoopFile, SIZES } from "../disk-day.ts"
import { type Mounted, mounted } from "../mounted.ts"
import type { Programs } from "../programs.ts"
import { isLog } from "../recorder.ts"

await chooseForFile(afterAll)

/**
 * Together they are most of the volume, and so much that the file could get shorter with what is set aside in it. With more than
 * 64 MiB, the tab that deletes them would flush until they are free, and leave nothing to the one that reads.
 */
const MANY = 72
const PAGES = 200
const FIRST = 7
const DRAFT = 99
/** More than a tab has to make. */
const FLUSHES = 9
/** How many saves come between the deletion and the one that is refused. */
const SAVES = [0, 1, 2, 3, 4, 5]
const SECOND_MS = 1000

class Refusing extends LoopFile {
  refusesLog = false
  override write(from: Uint8Array, options: { at: number }): number {
    if (this.refusesLog && from.length >= 8 && isLog({ at: options.at, bytes: from.slice() }))
      throw new DOMException("the device failed", "InvalidStateError")
    return super.write(from, options)
  }
}
function put(store: Programs, path: string, value: number, pages: number): void {
  const handle = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  expect(handle).toBeGreaterThanOrEqual(0)
  expect(store.write(handle, new Uint8Array(pages * PAGE).fill(value), 0)).toBe(pages * PAGE)
  store.close(handle)
}
/** What every byte of the file is, or an error number. */
function valueOf(store: Programs, path: string): number {
  const handle = store.open(path, OpenFlag.READ, 0)
  if (handle < 0) return handle
  const into = new Uint8Array(store.size(handle))
  const count = store.read(handle, into, 0)
  store.close(handle)
  if (count < 0) return count
  const isWhole = count === into.length && into.every((byte) => byte === into[0])
  return isWhole ? into[0]! : NaN
}
/** Its last save is refused in the log, after the contents were written. */
function leaveUnsaved(file: Refusing, saves: number): Mounted {
  const tab = mounted(file, SIZES)
  const { store, disk } = tab
  put(store, "/keep", FIRST, 1)
  for (let i = 0; i < MANY; i++) {
    put(store, `/big${i}`, 1 + i, PAGES)
    expect(store.sync()).toBe(0)
  }
  for (let i = 0; i < MANY; i++) store.unlink(`/big${i}`)
  expect(store.sync()).toBe(0)
  for (let i = 1; i <= saves; i++) {
    put(store, "/keep", FIRST + i, 1)
    expect(store.sync()).toBe(0)
  }
  put(store, "/draft", DRAFT, 100)
  file.refusesLog = true
  disk.save(false, true)
  file.refusesLog = false
  return tab
}
function comeBack({ store, disk }: Mounted, file: Refusing): void {
  expect(disk.isStillMine()).toBe(true)
  expect(disk.commit()).toBe(0)
  expect(valueOf(store, "/draft")).toBe(DRAFT)
  expect(valueOf(mounted(file, SIZES).store, "/draft")).toBe(DRAFT)
}

test.each(SAVES)(
  "nothing is lost when another tab reads and makes its flushes, %i saves after a large deletion",
  (saves) => {
    const file = new Refusing()
    const hidden = leaveUnsaved(file, saves)
    const length = file.getSize()
    const { store, disk } = mounted(file, SIZES)
    expect(valueOf(store, "/keep")).toBe(FIRST + saves)
    while (disk.step());
    for (let i = 0; i < FLUSHES && disk.isUnsettled; i++) disk.flushAhead()
    // It may be longer: each mount makes room for later saves.
    expect(file.getSize()).toBeGreaterThanOrEqual(length)
    comeBack(hidden, file)
  },
)
test.each(SAVES)(
  "nor when that tab rests for a second, %i saves after the deletion",
  async (saves) => {
    const file = new Refusing()
    const hidden = leaveUnsaved(file, saves)
    const { flushes } = file
    await liveDay(file, function* ({ w }) {
      tellSeen(w)
      yield SECOND_MS
    })
    expect(file.flushes).toBeGreaterThan(flushes)
    comeBack(hidden, file)
  },
)
