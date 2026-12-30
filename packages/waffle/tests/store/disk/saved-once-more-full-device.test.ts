/** The same as `saved-once-more.test.ts` on a device that is full. The second save needs the room that was set aside before. */
import type { Programs } from "../programs.ts"
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test"
import { isDirty } from "../../../kernel/tables/disk.ts"
import { isAllSaved } from "../../../kernel/page/own-disk.ts"
import { SharedDisk } from "../../../store/disk/disk.ts"
import { fileState, letGo } from "../../../store/disk/disk-hold.ts"
import { ASIDE, SEGMENT, SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { FileState, PAGE } from "../../../kernel/tables/store.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import { afterPowerCut, type Day, liveDay, synced } from "../disk-day.ts"
import { put, valueOf } from "../one-value.ts"
import { SparseFile } from "../full-device.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

afterEach(() => mock.restore())
const VALUE = 3
/** Long enough for all that the disk Worker does while nobody saves anything. */
const CALM_MS = 10_000
/** In the disk Worker's own time, which costs nothing. */
const MOST_MS = 10_000

/** A program does something in the middle of the last save, as often as it is said. */
class LateFile extends SparseFile {
  private late: () => void = () => {}
  private left = 0
  private w: Int32Array | undefined
  duringLastSave(w: Int32Array, late: () => void, times: number): void {
    this.w = w
    this.late = late
    this.left = times
  }
  override flush(): void {
    super.flush()
    const { w } = this
    // A save can flush before it takes what has changed.
    if (this.left === 0 || !w || isDirty(w)) return
    this.left--
    this.late()
  }
}

/** What becomes of contents that a program writes during the last save. */
const LateWrite = {
  SAVED: "it is saved",
  UNSAVED: "the page says that not all is saved",
  REFUSED: "the program hears that there is no room",
} as const
type LateWrite = (typeof LateWrite)[keyof typeof LateWrite]

interface Device {
  readonly how: string
  /** Room that the device still has when the tab begins to set some aside, in blocks. */
  readonly room: number
  /** The disk Worker has found out before the last save that the device is full. */
  readonly isKnown: boolean
  /** The last save writes where the file had nothing yet, and finds it out then. */
  readonly isFound: boolean
  /** What a program does before the last save, and what is there after that. */
  readonly early: (store: Programs) => void
  readonly files: readonly string[]
  /** For contents of one page, and of two. */
  readonly lateWrites: readonly LateWrite[]
}
const writeEarly = (store: Programs): void => {
  expect(put(store, "/early", VALUE)).toBe(PAGE)
}
const deleteSecond = (store: Programs): void => {
  expect(store.unlink("/second")).toBe(0)
}
const DEVICES: readonly Device[] = [
  {
    how: "that is known to be full",
    room: Infinity,
    isKnown: true,
    isFound: false,
    early: writeEarly,
    files: ["/first", "/second", "/early"],
    lateWrites: [LateWrite.SAVED, LateWrite.SAVED],
  },
  {
    how: "that only the last save finds full",
    room: Infinity,
    isKnown: false,
    isFound: true,
    early: writeEarly,
    files: ["/first", "/second", "/early"],
    lateWrites: [LateWrite.SAVED, LateWrite.SAVED],
  },
  // Enough for the rest of the log's own segments, and not for the others. So a deletion can be saved, and contents only
  // in the place of the one page that was deleted.
  {
    how: "that had not enough room to set all aside",
    room: (3 * SEGMENT) / PAGE,
    isKnown: false,
    isFound: false,
    early: deleteSecond,
    files: ["/first"],
    lateWrites: [LateWrite.SAVED, LateWrite.UNSAVED],
  },
  // Programs may add nothing there, but what they delete can be saved.
  {
    how: "that had not enough room to set all aside and is known to be full",
    room: (3 * SEGMENT) / PAGE,
    isKnown: true,
    isFound: false,
    early: deleteSecond,
    files: ["/first"],
    lateWrites: [LateWrite.REFUSED, LateWrite.REFUSED],
  },
]

interface Closed {
  /** What a new page finds after a power cut. */
  readonly found: Programs
  readonly isSaved: boolean
  /** What the last saves were refused. */
  readonly refusals: number
  readonly lastSaves: number
}
/** Files that are there from the start. More than there are flushes in two saves. */
const OLD = 40
async function lastSaveOn(
  { room, isKnown, early }: Device,
  late: (store: Programs) => void,
  times = 1,
): Promise<Closed> {
  const saves = spyOn(SharedDisk.prototype, "save")
  const file = new LateFile()
  let closed: Closed | undefined
  await liveDay(file, function* (day: Day) {
    const { store, w } = day
    for (const path of ["/first", "/second"]) put(store, path, VALUE)
    for (let i = 0; i < OLD; i++) put(store, `/old${i}`, VALUE)
    expect(yield* synced(day)).toBe(0)
    file.room = room
    yield CALM_MS
    expect(file.placed > ASIDE * SEGMENT_BLOCKS).toBe(room === Infinity)
    file.room = 0
    if (isKnown) {
      put(store, "/finds-out", VALUE)
      expect(yield* synced(day)).toBe(room === Infinity ? 0 : -Errno.NOSPC)
      expect(file.refused.length).toBeGreaterThan(0)
      expect(store.unlink("/finds-out")).toBe(0)
      expect(yield* synced(day)).toBe(0)
    }
    file.refused.length = 0
    early(store)
    file.duringLastSave(w, () => late(store), times)
    letGo(w)
    for (let ms = 0; ms < MOST_MS && fileState(w) !== FileState.CLOSED; ms++) yield 1
    expect(fileState(w)).toBe(FileState.CLOSED)
    closed = {
      found: afterPowerCut(file),
      isSaved: isAllSaved({ w, at: store.at }),
      refusals: file.refused.length,
      lastSaves: saves.mock.calls.filter(([, isLast]) => isLast).length,
    }
  })
  return closed!
}
const PATHS = ["/first", "/second", "/early", "/late"] as const
const filesIn = (store: Programs): string[] =>
  PATHS.filter((path) => valueOf(store, path) === VALUE)

test.each(DEVICES)(
  "what a program deletes during the last save is saved too, on a device $how",
  async (device) => {
    const { found, isSaved, refusals } = await lastSaveOn(device, (store) => {
      expect(store.unlink("/first")).toBe(0)
    })
    expect(filesIn(found)).toEqual(device.files.filter((path) => path !== "/first"))
    expect(isSaved).toBe(true)
    expect(refusals > 0).toBe(device.isFound)
  },
)
test.each(
  DEVICES.flatMap((device) =>
    device.lateWrites.map((outcome, i) => ({ ...device, outcome, pages: i + 1 })),
  ),
)(
  "a program writes contents of $pages pages during the last save, on a device $how: $outcome",
  async ({ outcome, pages, ...device }) => {
    const wrote: number[] = []
    const { found, isSaved } = await lastSaveOn(device, (store) => {
      wrote.push(put(store, "/late", VALUE, pages))
    })
    expect(wrote).toEqual([outcome === LateWrite.REFUSED ? -Errno.NOSPC : pages * PAGE])
    expect(isSaved).toBe(outcome !== LateWrite.UNSAVED)
    const late = outcome === LateWrite.SAVED ? ["/late"] : []
    expect(filesIn(found)).toEqual(device.files.concat(late))
  },
)
test.each(DEVICES)(
  "a program that deletes something in every flush gets one save more, and the page says that not all is saved, on a device $how",
  async (device) => {
    let deleted = 0
    const { found, isSaved, lastSaves } = await lastSaveOn(
      device,
      (store) => expect(store.unlink(`/old${deleted++}`)).toBe(0),
      Infinity,
    )
    expect([lastSaves, isSaved]).toEqual([2, false])
    // Only what was deleted in the last flush of all is still there.
    const gone = Array.from({ length: OLD }, (_, i) => valueOf(found, `/old${i}`) !== VALUE)
    expect(gone.lastIndexOf(true)).toBe(deleted - 2)
    expect(gone.filter(Boolean).length).toBe(deleted - 1)
  },
)
