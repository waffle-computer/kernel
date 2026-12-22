/** The page of the prototype with watched files, for the checks of what the page does while its disk does not answer. */
import { doubtFile, fileState, letGo, takeBack } from "../../files/src/shared/disk-hold.ts"
import { FileState } from "../../files/src/shared/layout.ts"
import { current, ops } from "../../combined/page.ts"
import { place, screens } from "../../terminals/page.ts"

const TICK_MS = 10
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** What the page noted about one watch that needs the disk. */
export interface Watched {
  /** Undefined as long as it has no answer. */
  answer?: string
  /** What was heard of the files since. */
  readonly events: string[]
  /** The longest time in which the page did nothing else, in milliseconds. */
  longest: number
}
let watched: Watched = { events: [], longest: 0 }
let ticking: ReturnType<typeof setInterval> | undefined

function measure(): void {
  clearInterval(ticking)
  const mine = watched
  let last = performance.now()
  ticking = setInterval(() => {
    const now = performance.now()
    mine.longest = Math.max(mine.longest, now - last)
    last = now
  }, TICK_MS)
}
async function until(state: FileState): Promise<void> {
  while (fileState(current().files.w) !== state) await sleep(TICK_MS)
}

Object.assign(ops, {
  /** The page starts to watch, and nobody waits for its answer. */
  async beginWatch(path: string): Promise<void> {
    screens()
    watched = { events: [], longest: 0 }
    measure()
    const mine = watched
    void place.watch(path, { onBatch: ({ events }) => void mine.events.push(...events.map(({ name }) => name ?? "")) }).then(
      () => (mine.answer = "watches"),
      (error: Error) => (mine.answer = error.message),
    )
  },
  watched: async (): Promise<Watched> => watched,
  async letGo(): Promise<void> {
    letGo(current().files.w)
    await until(FileState.CLOSED)
  },
  async takeBack(): Promise<void> {
    takeBack(current().files.w)
    await until(FileState.OPEN)
  },
  /** The disk Worker asks the browser whether the file is still there, before it reads anything. */
  async doubt(): Promise<void> {
    doubtFile(current().files.w)
  },
})
