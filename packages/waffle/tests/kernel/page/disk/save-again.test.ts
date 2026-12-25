/** The end of a page whose disk refuses the last save, but not for good. */
import { afterEach, expect, onTestFinished, spyOn, test } from "bun:test"
import { Flag } from "../../../../store/disk/head-values.ts"
import { setFileState } from "../../../../store/disk/disk-hold.ts"
import { isAllKept, type StoreWords } from "../../../../store/disk/unsaved.ts"
import { put } from "../../../store/disk-day.ts"
import { DiskHold, FileState, Head, layoutOf, PAGE_OWNER, SharedStore } from "../../core.ts"
import { mountedDisk, QuietWorker, startMounted } from "./quiet-worker.ts"
import { type LateFile, Moment, type RefusingDisk, SIZES, Told } from "./refusing-disk.ts"

/** Only for one that does not end. */
const NEVER = 60_000
const SHORT_MS = 100

let worker: Worker | undefined
afterEach(() => worker?.terminate())

/** What the disk Worker tells while a page with a new file ends, and what the page hears. */
async function ended(refusals: number, limitMs: number, late?: LateFile, onSlow?: () => void) {
  const memory = new SharedArrayBuffer(layoutOf(SIZES).bytes)
  const told: Told[] = []
  worker = new Worker(new URL("refusing-disk.ts", import.meta.url))
  const mounted = new Promise<void>((resolve) => {
    worker!.onmessage = ({ data }: MessageEvent<Told>) => {
      if (data === Told.MOUNTED) resolve()
      else if (data === Told.SLOW) onSlow?.()
      else told.push(data)
    }
  })
  worker.postMessage({ memory, refusals, ...(late && { late }) } satisfies RefusingDisk)
  await mounted
  const store = new SharedStore(memory, layoutOf(SIZES), PAGE_OWNER)
  put(store, "/last", 2)
  const words: StoreWords = { w: store.w, at: layoutOf(SIZES) }
  const isSaved = await (await mountedDisk()).close(words, limitMs)
  return { isSaved, isKept: isAllKept(words), told }
}

test.each([1, 2, 3])(
  "a last save that the disk refuses is tried again, and so is the next one. Refused: %i",
  async (refusals) => {
    const { isSaved, isKept, told } = await ended(refusals, NEVER)
    expect([isSaved, isKept]).toEqual([true, true])
    expect(told.slice(0, 2)).toEqual([Told.GIVEN, Told.TAKEN])
  },
)
test("a disk that takes the last save is not asked for the volume again", async () => {
  const { isSaved, told } = await ended(0, NEVER)
  expect(isSaved).toBe(true)
  expect(told).not.toContain(Told.TAKEN)
})
test("a disk that never takes it is given up, and the page says so", async () => {
  expect(await ended(Infinity, SHORT_MS)).toMatchObject({ isSaved: false, isKept: false })
})

/** The page's clock is this much ahead from the moment that somebody calls the answer. */
function skipLater(ms: number): () => void {
  const now = performance.now.bind(performance)
  let ahead = 0
  const clock = spyOn(performance, "now").mockImplementation(() => now() + ahead)
  onTestFinished(() => clock.mockRestore())
  return () => (ahead = ms)
}
test.each([
  { moment: Moment.REFUSED, isKept: true },
  { moment: Moment.RETURNING, isKept: true },
  { moment: Moment.SAVING, isKept: true },
  { moment: Moment.TOO_SLOW, isKept: true },
  // It comes after the last look of the disk Worker, so the page says that it is lost.
  { moment: Moment.CLOSING, isKept: false },
])(
  "what changes after a refused last save is saved, or the page says that it isn't. When: $moment",
  async ({ moment, isKept }) => {
    const isSaved = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    const answer = await ended(1, NEVER, { moment, isSaved }, skipLater(NEVER))
    expect([answer.isSaved, Atomics.load(isSaved, 0) === 1]).toEqual([isKept, isKept])
  },
)

/** The disk has refused the last save, and the file is closed. */
async function refused(worker?: QuietWorker) {
  const memory = new SharedArrayBuffer(layoutOf(SIZES).bytes)
  const at = layoutOf(SIZES)
  SharedStore.format(memory, at, false)
  const w = new Int32Array(memory)
  Atomics.store(w, Head.COMMITTING, Flag.UP)
  const seen: boolean[] = []
  const stuck = { isThere: async () => true, free: async () => void seen.push(true) }
  const disk = await startMounted({ stuck }, worker)
  const closing = (limitMs: number, gone?: Promise<void>): Promise<boolean> => {
    const answer = disk.close({ w, at }, limitMs, gone)
    setFileState(w, FileState.CLOSED)
    return answer
  }
  return { w, disk, seen, closing }
}
const isHeld = (w: Int32Array): boolean => Atomics.load(w, Head.DISK_HOLD) === DiskHold.KEEP
/** The page finds the file closed, and has asked for it again before any timer runs. */
async function untilTriedAgain(w: Int32Array): Promise<void> {
  await Bun.sleep(1)
  expect(isHeld(w)).toBe(true)
}

test("when somebody else has the volume by then, the page waits no longer than its limit, and the disk Worker leaves the line", async () => {
  const { w, disk, seen, closing } = await refused()
  const answer = closing(SHORT_MS)
  await untilTriedAgain(w)
  setFileState(w, FileState.RETURNING)
  while (isHeld(w)) await Bun.sleep(1)
  setFileState(w, FileState.CLOSED)
  expect(await answer).toBe(false)
  await disk.end()
  expect(seen).toEqual([])
})
test("a disk Worker that says nothing in line may still get the volume, so the page's end frees it", async () => {
  const { w, disk, seen, closing } = await refused()
  const answer = closing(SHORT_MS)
  await untilTriedAgain(w)
  setFileState(w, FileState.RETURNING)
  expect(await answer).toBe(false)
  await disk.end()
  expect(seen).toEqual([true])
})
test("a store that has failed for good is not tried again", async () => {
  const { w, closing } = await refused()
  Atomics.store(w, Head.FAILED, Flag.UP)
  expect(await closing(NEVER)).toBe(false)
  expect(isHeld(w)).toBe(false)
})
test("a page whose volume was changed by somebody else meanwhile waits no longer", async () => {
  const worker = new QuietWorker()
  const { w, closing } = await refused(worker)
  const answer = closing(NEVER)
  await untilTriedAgain(w)
  setFileState(w, FileState.CHANGED)
  worker.say({ trouble: { code: "OWNER_LOST", message: "somebody else wrote to it" } })
  expect(await answer).toBe(false)
})
test("nor does one whose disk Worker is gone by then", async () => {
  const gone = Promise.withResolvers<void>()
  const { w, closing } = await refused()
  const answer = closing(NEVER, gone.promise)
  await untilTriedAgain(w)
  gone.resolve()
  expect(await answer).toBe(false)
})
