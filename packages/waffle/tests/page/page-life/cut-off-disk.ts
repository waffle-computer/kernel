/** For `kept.ts`: a disk on which a save is cut off at a certain moment, whatever else the computer does. */
import { Head } from "../../../kernel/tables/store.ts"
import { changedDisk, HANGS, SETTLE_MS } from "../../kernel/page/api/life/tools.ts"
import { PAGE_BYTES } from "./kept-plan.ts"

const LOOK_MS = 10
/** A large save. Its pages alone are more than `CUT_OFF_BYTES`, without the log that is counted here too. */
const SAVE_BYTES = 1100 * PAGE_BYTES
/** Once so many pages are changed, all of them go into one save. A smaller save before that leaves the program as many. */
const PAGES_DUE = 1200
/** So much of the first save has been written again when that is cut off too. It is less than all of it. */
const AGAIN_BYTES = 1024 * 1024

export interface CutOff {
  /** The first time after a whole save. Another time while that one is written again. */
  readonly times: number
  /** How long the disk rests after each write once that is over. */
  readonly laterMs: number
}
/** What went to the disk between opening the file again and the first flush after that. */
export interface WrittenAgain {
  readonly writes: number
  readonly bytes: number
}
interface Report {
  readonly again: WrittenAgain
}
const isReport = (message: unknown): message is Report =>
  typeof message === "object" && message !== null && "again" in message

/**
 * It waits for a program that writes `MARK` and many pages after it. From then on the disk Worker goes on after a small save only when
 * enough pages for a large one are changed. After the large one it says `HANGS`, and waits until the browser has begun to stop the page.
 * So the next save is given up at its first write, and the large one has to be written again. A save is over in the turn in which it
 * began, so what comes at the end of that turn comes between two saves.
 */
export function cutOffDisk(
  { times, laterMs }: CutOff,
  tell: (again: WrittenAgain) => void,
): Worker {
  const worker = changedDisk(`
    const { flush, close } = prototype
    const nobody = new Int32Array(new SharedArrayBuffer(4))
    const rest = (ms) => Atomics.wait(nobody, 0, 0, ms)
    let [left, inTurn, isMet, isCut] = [${times}, 0, false, false]
    let words, again
    addEventListener("message", ({ data: { memory, at } }) => {
      if (memory) words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    })
    const waitUntil = (isDone) => {
      const end = performance.now() + ${SETTLE_MS}
      while (!isDone() && performance.now() < end) rest(${LOOK_MS})
    }
    const cut = () => {
      left--
      isCut = true
      postMessage(${JSON.stringify(HANGS)})
      waitUntil(() => Atomics.load(words, ${Head.PAGE_STOPPED}) !== 0)
    }
    const endTurn = () => {
      const bytes = inTurn
      inTurn = 0
      if (!isMet || isCut) return
      if (bytes >= ${SAVE_BYTES}) return cut()
      waitUntil(() => Atomics.load(words, ${Head.DIRTY_PAGE_COUNT}) >= ${PAGES_DUE})
    }
    const count = (bytes) => {
      if (inTurn === 0) queueMicrotask(endTurn)
      inTurn += bytes
      if (!again) return
      again.writes++
      again.bytes += bytes
    }
    prototype.write = function (from, options) {
      const bytes = write.call(this, from, options)
      isMet ||= isMarked(from)
      count(bytes)
      if (isCut && left === 0) rest(${laterMs})
      else if (again?.bytes >= ${AGAIN_BYTES}) cut()
      return bytes
    }
    prototype.flush = function () {
      flush.call(this)
      if (again) postMessage({ again })
      again = undefined
    }
    prototype.close = function () {
      if (isCut) again = { writes: 0, bytes: 0 }
      return close.call(this)
    }`)
  // As in `changedDisk`: the kernel must not hear it.
  worker.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (!isReport(event.data)) return
    event.stopImmediatePropagation()
    tell(event.data.again)
  })
  return worker
}
