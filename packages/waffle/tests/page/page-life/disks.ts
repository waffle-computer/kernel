/** The disk Worker that ships, on a disk with a flaw that the test chooses. */
import { MARK } from "../../kernel/page/api/life/tools.ts"

const moduleOf = (script: string): string =>
  URL.createObjectURL(new Blob([script], { type: "text/javascript" }))
/** `change` runs before the Worker opens a file, and may replace methods of `prototype`. `first` runs before the Worker's own code. */
function changedDisk(change: string, first = ""): Worker {
  const script = `
    import ${JSON.stringify(moduleOf(first))}
    import ${JSON.stringify(new URL("/disk-worker.js", location.href).href)}
    const { prototype } = FileSystemSyncAccessHandle
    const { write, flush } = prototype
    const isMarked = (from) => new TextDecoder().decode(from.slice()).includes(${JSON.stringify(MARK)})
    ${change}`
  return new Worker(moduleOf(script), { type: "module" })
}
/** What a disk without room does next. */
export const Room = {
  NONE: 0,
  /** It refuses one more write, and takes the others. */
  AFTER_ONE_MORE: 1,
  FREE: 2,
  /** Its next write waits for the page before it is refused. */
  HOLDS_THE_NEXT: 3,
  /** That write waits now. */
  HOLDS: 4,
} as const
/** The words that the page and the disk Worker share. */
const [ROOM, WAITS, WORDS] = [0, 1, 2]
export const noRoom = (): Int32Array =>
  new Int32Array(new SharedArrayBuffer(WORDS * Int32Array.BYTES_PER_ELEMENT))
/** The Worker waits in a way that lets it hear messages. The kernel's tables only know its other sleep. */
export const isListening = (room: Int32Array): boolean => Atomics.load(room, WAITS) > 0
/** Refuses everything from the marked text on, as long as `room` says so. The Worker sleeps between its jobs and hears no message then, so it looks there. */
export function fullForNow(room: Int32Array): Worker {
  const worker = changedDisk(
    `
    let isFull = false
    prototype.write = function (from, options) {
      isFull ||= isMarked(from)
      if (!isFull || Atomics.load(self.room, ${ROOM}) === ${Room.FREE}) return write.call(this, from, options)
      Atomics.compareExchange(self.room, ${ROOM}, ${Room.AFTER_ONE_MORE}, ${Room.FREE})
      if (Atomics.compareExchange(self.room, ${ROOM}, ${Room.HOLDS_THE_NEXT}, ${Room.HOLDS}) === ${Room.HOLDS_THE_NEXT})
        Atomics.wait(self.room, ${ROOM}, ${Room.HOLDS})
      throw new DOMException("full", "QuotaExceededError")
    }`,
    `
    addEventListener("message", (event) => {
      if (!event.data.room) return
      event.stopImmediatePropagation()
      self.room = event.data.room
    })
    const { waitAsync } = Atomics
    Atomics.waitAsync = (...args) => {
      const wait = waitAsync.apply(Atomics, args)
      const { room } = self
      if (!wait.async || !room) return wait
      Atomics.add(room, ${WAITS}, 1)
      wait.value.then(() => Atomics.sub(room, ${WAITS}, 1))
      return wait
    }`,
  )
  worker.postMessage({ room })
  return worker
}
const STEP = "slow disk step"
/** The page counts the pauses, separately from how long the real storage calls take. */
export function slowDisk(ms: number, step: () => void): Worker {
  const worker = changedDisk(`
    let isSlow = false
    const pause = () => {
      if (!isSlow) return
      postMessage(${JSON.stringify(STEP)})
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms})
    }
    prototype.write = function (from, options) {
      isSlow ||= isMarked(from)
      pause()
      return write.call(this, from, options)
    }
    prototype.flush = function () {
      pause()
      return flush.call(this)
    }`)
  worker.addEventListener("message", (event) => {
    if (event.data !== STEP) return
    event.stopImmediatePropagation()
    step()
  })
  return worker
}
