/** The end of a page whose disk refuses the last save. The disk Worker's loop is the real one. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Park } from "../../../../kernel/page/api/life/options.ts"
import { type PageView, Parking, Sight } from "../../../../kernel/page/api/life/parking.ts"
import { doubtFile } from "../../../../store/disk/disk-hold.ts"
import { hasUnsaved, isAllKept, type StoreWords } from "../../../../store/disk/unsaved.ts"
import { FileState, Head, kernelLayout, PAGE } from "../../core.ts"
import { memoryFor } from "../api/memory.ts"
import { Beside } from "../beside.ts"
import { QuietWorker, startMounted } from "./quiet-worker.ts"
import {
  Device,
  GONE,
  LAST,
  type LateFile,
  Moment,
  type RefusingDisk,
  Told,
} from "./refusing-disk.ts"
import { chooseForFile } from "../../scene.ts"

await chooseForFile(afterAll)

const SIZES = { rows: 64, pages: 64, processes: 32, pipes: 16, blocks: 32 }
/** What the page has written before it ends. */
const BYTES = new Uint8Array(PAGE).fill(2)
/** Only for one that does not end. */
const NEVER = 60_000
const SHORT_MS = 100
/** More than a disk Worker that rests between its tries has in so short a time. */
const MANY_TRIES = 20

let worker: Worker | undefined
afterEach(() => worker?.terminate())

/** Somebody looks at a page on a phone. */
class Eyes implements PageView {
  see: (sight: Sight) => void = () => {}
  isHidden(): boolean {
    return false
  }
  isStoppedWhenHidden(): boolean {
    return true
  }
  listen(listener: (sight: Sight) => void): () => void {
    this.see = listener
    return () => (this.see = () => {})
  }
}
type Played = Omit<RefusingDisk, "memory" | "at">
/** Somebody who deletes a file at that moment. */
const lateAt = (moment: Moment): LateFile => ({ moment, isSaved: oneWord(), isDone: oneWord() })
const oneWord = (): Int32Array =>
  new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
/** What happens once the disk Worker has said it. */
type Then = Partial<Readonly<Record<Told, () => void>>>
interface Ending {
  readonly eyes: Eyes
  /** Ends a page with two new files. */
  close(limitMs: number): Promise<boolean>
  readonly words: StoreWords
  /** Without what says only that the device goes on. */
  readonly told: readonly Told[]
  /** Until the disk Worker has said that it gave the lock back. The page can see sooner that the file is closed. */
  untilGiven(): Promise<void>
  /** The page had to end the disk Worker to have the lock. */
  readonly isFreed: () => boolean
}
async function page(disk: Played, then: Then = {}): Promise<Ending> {
  const at = kernelLayout(SIZES)
  const { memory } = memoryFor(at)
  const beside = new Beside(memory, at)
  const deleteLate = (): void => {
    expect(beside.system.unlink(GONE)).toBe(0)
    const { isDone } = disk.late!
    Atomics.store(isDone, 0, 1)
    Atomics.notify(isDone, 0)
  }
  const told: Told[] = []
  const quiet = new QuietWorker()
  worker = new Worker(new URL("refusing-disk.ts", import.meta.url))
  // Else a test would wait for a Worker that is no more.
  const failed = new Promise<never>((_, reject) => {
    worker!.onerror = ({ message }) => reject(new Error(`the played disk Worker: ${message}`))
  })
  failed.catch(() => {})
  const mounted = new Promise<void>((resolve) => {
    worker!.onmessage = ({ data }: MessageEvent<Told>) => {
      if (data === Told.MOUNTED) return resolve()
      if (data === Told.MOVED) return quiet.say({ moved: true })
      if (data === Told.LATE) return deleteLate()
      told.push(data)
      then[data]?.()
    }
  })
  worker.postMessage({ memory, at, ...disk } satisfies RefusingDisk)
  await Promise.race([mounted, failed])
  expect([LAST, GONE].map((path) => beside.system.write(path, BYTES))).toEqual([PAGE, PAGE])
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const words: StoreWords = { w, at }
  let isFreed = false
  const stuck = {
    isThere: async () => true,
    isHeld: async () => false,
    free: async () => void (isFreed = true),
  }
  const own = await startMounted({ stuck }, quiet)
  const eyes = new Eyes()
  const parking = new Parking(eyes, Park.Auto)
  parking.opened(w)
  const close = async (limitMs: number): Promise<boolean> => {
    parking.end(false)
    const answer = await Promise.race([own.close(words, limitMs), failed])
    await own.end()
    return answer
  }
  const untilGiven = async (): Promise<void> => {
    while (!told.includes(Told.GIVEN)) await Promise.race([Bun.sleep(1), failed])
  }
  return { eyes, close, words, told, untilGiven, isFreed: () => isFreed }
}
const full = (times: number): Played => ({
  writes: Array<Device>(times).fill(Device.FULL),
  rest: Device.WELL,
})
const FULL = { writes: [], rest: Device.FULL }

test.each([0, 1, 2, 3])(
  "a last save that the disk refuses is tried again, and nobody else can have the volume before. Refused: %i",
  async (refusals) => {
    const { close, words, told, untilGiven, isFreed } = await page(full(refusals))
    expect([await close(NEVER), isAllKept(words)]).toEqual([true, true])
    await untilGiven()
    expect(told).toEqual(Array<Told>(refusals).fill(Told.REFUSED).concat(Told.GIVEN))
    expect(isFreed()).toBe(false)
  },
)
test("a disk that never takes it is given up in time, the page says so, and others can have the volume", async () => {
  const { close, words, told, untilGiven, isFreed } = await page(FULL)
  expect([await close(SHORT_MS), isAllKept(words)]).toEqual([false, false])
  await untilGiven()
  // One try and the last one, and each asks twice at most. Without a pause between them there would be hundreds.
  expect(told.filter((one) => one === Told.REFUSED).length).toBeLessThan(MANY_TRIES)
  expect(isFreed()).toBe(false)
})
test("a disk that refuses once and then hangs is given up too", async () => {
  const { close, told, isFreed } = await page({ writes: [Device.FULL], rest: Device.HANGS })
  expect(await close(SHORT_MS)).toBe(false)
  expect([told, isFreed()]).toEqual([[Told.REFUSED], true])
})
test("a site that is cleared while the end tries again ends it at once", async () => {
  let w: Int32Array | undefined
  const ending = await page(
    { ...FULL, isCleared: true },
    { [Told.REFUSED]: () => w && doubtFile(w) },
  )
  ;({ w } = ending.words)
  expect(await ending.close(NEVER)).toBe(false)
  expect([Atomics.load(w, Head.FILE_STATE), ending.isFreed()]).toEqual([FileState.CLEARED, true])
})
test("a page that ends saves everything before it waits for what a doubt meant, because the browser may never say so", async () => {
  const { close, words } = await page({ ...full(0), isSilent: true })
  doubtFile(words.w)
  // Whether it calls that saved depends on which of the two notices first that the time is over.
  await close(SHORT_MS)
  expect(hasUnsaved(words)).toBe(false)
})
test("a store that has failed for good is not tried again", async () => {
  const { close, words, told, untilGiven } = await page({ writes: [], rest: Device.BROKEN })
  expect(await close(NEVER)).toBe(false)
  await untilGiven()
  expect([Atomics.load(words.w, Head.FAILED) !== 0, told]).toEqual([true, [Told.GIVEN]])
})
test("nor is one that fails in the second try, although something changed meanwhile that nobody can save any more", async () => {
  const { close, words, told, untilGiven } = await page({
    writes: [Device.FULL],
    rest: Device.BROKEN,
    late: lateAt(Moment.SAVING),
  })
  expect(await close(NEVER)).toBe(false)
  await untilGiven()
  expect([Atomics.load(words.w, Head.FAILED) !== 0, hasUnsaved(words)]).toEqual([true, true])
  expect(told).toEqual([Told.REFUSED, Told.GIVEN])
})

test.each([0, 1])(
  "a volume that somebody else has changed is not tried again, and what was not saved by then is not saved. Refused before: %i",
  async (refusals) => {
    const refused = Array<Device>(refusals).fill(Device.FULL)
    const { close, words, told, isFreed } = await page({
      writes: refused.concat(Device.TAKEN),
      rest: Device.WELL,
    })
    expect(await close(NEVER)).toBe(false)
    expect(Atomics.load(words.w, Head.FILE_STATE)).toBe(FileState.CHANGED)
    expect([told.filter((what) => what === Told.REFUSED).length, isFreed()]).toEqual([
      refusals,
      true,
    ])
  },
)

test.each([Sight.Hidden, Sight.Left])(
  "a page that is %s when its end begins gives the volume to others at once, although the disk refuses",
  async (sight) => {
    const { close, eyes, untilGiven } = await page(FULL)
    const answer = close(NEVER)
    eyes.see(sight)
    expect(await answer).toBe(false)
    await untilGiven()
  },
)
test.each([Sight.Hidden, Sight.Left])(
  "so does a page that is %s while its end tries again, and it doesn't take the volume back",
  async (sight) => {
    let eyes: Eyes | undefined
    const ending = await page(FULL, { [Told.REFUSED]: () => eyes?.see(sight) })
    ;({ eyes } = ending)
    expect(await ending.close(NEVER)).toBe(false)
    await ending.untilGiven()
    eyes.see(Sight.Visible)
    await Bun.sleep(SHORT_MS)
    expect(ending.told.at(-1)).toBe(Told.GIVEN)
    expect(Atomics.load(ending.words.w, Head.FILE_STATE)).toBe(FileState.CLOSED)
  },
)

test.each([
  { moment: Moment.REFUSED, isKept: true },
  { moment: Moment.SAVING, isKept: true },
  { moment: Moment.HIDDEN, isKept: true },
  // It comes after the last look of the disk Worker, so the page says that it is lost.
  { moment: Moment.CLOSING, isKept: false },
])(
  "what changes after a refused last save is saved, or the page says that it isn't. When: $moment",
  async ({ moment, isKept }) => {
    const late = lateAt(moment)
    let eyes: Eyes | undefined
    const ending = await page({ ...full(1), late }, { [Told.SLOW]: () => eyes?.see(Sight.Hidden) })
    ;({ eyes } = ending)
    expect([await ending.close(NEVER), Atomics.load(late.isSaved, 0) === 1]).toEqual([
      isKept,
      isKept,
    ])
  },
)
