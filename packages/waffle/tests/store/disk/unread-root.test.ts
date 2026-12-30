import { afterAll, expect, test } from "bun:test"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { OpenFlag } from "../../../kernel/tables/files.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { HandleLost, Unreadable } from "../../../store/disk/disk-file.ts"
import { leadsToSame, R, readRoots } from "../../../store/disk/root.ts"
import { BadFile } from "../bad-file.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted, type Sizes } from "../mounted.ts"
import type { Programs } from "../programs.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

/**
 * A mount looks at the two root records twice, and compares them again whenever its file is open again. The device may give one
 * of them in one look and not in the next. That says nothing about whose volume it is.
 */
const SIZES: Sizes = { inodes: 256, pages: 256 }
const ROOT_BYTES = 128
/** Both leave the volume with a record in each place. */
const SAVED = 4
const Look = { FIRST: 0, SECOND: 1 } as const

/** The device does not give the root record in `place` in these looks at it, and gives it in any other. */
class Blinking extends BadFile {
  place = -1
  misses: readonly number[] = []
  private looks = 0
  override read(into: Uint8Array, options: { at: number }): number {
    const isIt = options.at === this.place * PAGE && into.length === ROOT_BYTES
    if (isIt && this.misses.includes(this.looks++))
      throw new DOMException("the device fails", "UnknownError")
    return super.read(into, options)
  }
}

function put(store: Programs, path: string, value: number): void {
  const h = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  expect(store.write(h, new Uint8Array(PAGE).fill(value), 0)).toBe(PAGE)
  store.close(h)
}
function save(store: Programs, path: string, value: number): void {
  put(store, path, value)
  expect(store.sync()).toBe(0)
}
function valueOf(store: Programs, path: string): number {
  const h = store.open(path, OpenFlag.READ, 0)
  if (h < 0) return h
  const page = new Uint8Array(PAGE)
  const count = store.read(h, page, 0)
  store.close(h)
  return count === PAGE ? page[0]! : Math.min(count, -1)
}

/** Both records lead to the same place in the log. */
function inOneLog(): MemoryFile {
  const file = new MemoryFile()
  const { store } = mounted(file, SIZES)
  for (let i = 1; i <= SAVED; i++) save(store, "/a", i)
  return file
}
/** The newest one leads to a new tree, and the other one does not yet. */
function betweenTwoTrees(): MemoryFile {
  const file = new MemoryFile()
  const { store, disk } = mounted(file, SIZES)
  for (let i = 1; i <= SAVED; i++) save(store, "/a", i)
  disk.checkpointAt = 0
  for (;;) {
    while (disk.step());
    const [newest, older] = readRoots(file)
    if (older && !leadsToSame(newest!, older)) return file
    save(store, "/a", SAVED)
  }
}
const VOLUMES = { "in one log": inOneLog, "between two trees": betweenTwoTrees }
const Which = { NEWEST: "newest", OLDER: "older" } as const
type Which = (typeof Which)[keyof typeof Which]
function placeOf(file: MemoryFile, which: Which): number {
  const [newest, older] = readRoots(file)
  return (which === Which.NEWEST ? newest! : older!)[R.GENERATION]! & 1
}

interface Kept extends Mounted {
  readonly file: Blinking
}
function start(from: MemoryFile, which: Which, misses: readonly number[]): Kept {
  const file = new Blinking(from)
  Object.assign(file, { place: placeOf(from, which), misses })
  return { ...mounted(file, SIZES), file }
}

/** It saves, and its file ends with the first write that goes to this place or to a later one. */
function endsAt({ store, disk, file }: Kept, place: number): void {
  put(store, "/b", 1)
  let ends = 0
  file.write = (from, options) => {
    if (options.at < place) return BadFile.prototype.write.call(file, from, options)
    ends++
    throw new HandleLost("ended")
  }
  disk.save()
  expect(ends).toBe(1)
  file.write = BadFile.prototype.write
}
/** What a tab does between its start and the moment when it has the file again. */
const DAYS: Record<string, (it: Kept) => void> = {
  "it has only read": ({ store }) => expect(valueOf(store, "/a")).toBe(SAVED),
  "it has saved once": ({ store }) => save(store, "/b", 1),
  "its file has ended before its mark got there": (it) => endsAt(it, 0),
  "its file has ended behind its mark": (it) => endsAt(it, 2 * PAGE),
}
/** A mount that never saw the newest record cannot tell it from one that somebody else has written since. */
const MISSES: readonly (readonly [Which, readonly number[]])[] = [
  [Which.NEWEST, [Look.SECOND]],
  [Which.OLDER, [Look.SECOND]],
  [Which.OLDER, [Look.FIRST, Look.SECOND]],
]
const OWN = Object.keys(VOLUMES).flatMap((volume) =>
  Object.keys(DAYS).map((day) => [volume, day] as const),
)
test.each(OWN)(
  "a tab knows its volume again when it could not read a root record as it began: %s, %s",
  (volume, day) => {
    for (const [which, misses] of MISSES) {
      const it = start(VOLUMES[volume as keyof typeof VOLUMES](), which, misses)
      DAYS[day]!(it)
      // Whoever has the file again twice has to know it twice.
      expect([which, misses, it.disk.isStillMine(), it.disk.isStillMine()]).toEqual([
        which,
        misses,
        true,
        true,
      ])
      save(it.store, "/c", 3)
      for (const keeps of [true, false]) {
        const after = mounted(
          it.file.crashed(() => keeps),
          SIZES,
        )
        expect([valueOf(after.store, "/a"), valueOf(after.store, "/c")]).toEqual([SAVED, 3])
        expect(checkDisk(after.store, after.disk)).toEqual([])
      }
    }
  },
)

const ALL_MISSES = MISSES.concat([[Which.NEWEST, [Look.FIRST, Look.SECOND]]])
test.each(Object.entries(VOLUMES))(
  "it notices whoever has saved meanwhile, also when they could not read a record: %s",
  (_, make) => {
    for (const [which, misses] of ALL_MISSES)
      for (const unread of [undefined, Which.NEWEST, Which.OLDER]) {
        const from = make()
        const { disk, file } = start(from, which, misses)
        if (unread) file.bad = placeOf(from, unread)
        const other = mounted(file, SIZES)
        save(other.store, "/d", 4)
        expect(file.bad).toBe(-1)
        expect([which, misses, unread, disk.isStillMine()]).toEqual([which, misses, unread, false])
        expect(valueOf(mounted(file, SIZES).store, "/d")).toBe(4)
      }
  },
)

test("it does not go on while the device cannot read the place that may have somebody's mark", () => {
  for (const [which, misses] of ALL_MISSES)
    for (const isOthers of [false, true]) {
      const from = inOneLog()
      const { disk, file } = start(from, which, misses)
      if (isOthers) save(mounted(file, SIZES).store, "/d", 4)
      for (const place of [0, 1]) {
        file.bad = place
        expect(() => disk.isStillMine()).toThrow(Unreadable)
      }
    }
})

test("a record that is there only in part, in a place that it could not read, may be somebody's", () => {
  const from = inOneLog()
  const { disk, file } = start(from, Which.OLDER, [Look.FIRST, Look.SECOND])
  file.data[placeOf(from, Which.OLDER) * PAGE + R.OWNER * 4]! ^= 1
  expect(disk.isStillMine()).toBe(false)
  expect(valueOf(mounted(file, SIZES).store, "/a")).toBe(SAVED)
})

test("a volume whose second record has not come yet is known again too", () => {
  const file = inOneLog()
  const second = placeOf(file, Which.NEWEST)
  const first = file.crashed(() => true)
  first.data.fill(0, second * PAGE, (second + 1) * PAGE)
  expect(readRoots(first).length).toBe(1)
  const again = new Blinking(first)
  Object.assign(again, { place: second, misses: [Look.FIRST, Look.SECOND] })
  const { store, disk } = mounted(again, SIZES)
  expect(valueOf(store, "/a")).toBe(SAVED)
  expect(disk.isStillMine()).toBe(true)
  save(store, "/c", 3)
  expect(valueOf(mounted(again, SIZES).store, "/c")).toBe(3)
})
