/** The disk Worker that ships, on a disk with a flaw that the test chooses. */
import { MARK } from "../../kernel/page/api/life/tools.ts"

/** The channel on which a troubled disk tells of its failure. */
export const TROUBLED = "the disk has failed once"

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
/** Fails the first time that it is given the marked text, and never again. */
export const troubledDisk = (): Worker =>
  changedDisk(`
    let hasFailed = false
    prototype.write = function (from, options) {
      if (hasFailed || !isMarked(from)) return write.call(this, from, options)
      hasFailed = true
      new BroadcastChannel(${JSON.stringify(TROUBLED)}).postMessage(undefined)
      throw new DOMException("failed once", "QuotaExceededError")
    }`)
/** Refuses everything from the marked text on, until `room` is 1. The Worker sleeps between its jobs and hears no message then, so it looks there. */
export function fullForNow(room: Int32Array): Worker {
  const worker = changedDisk(
    `
    let isFull = false
    prototype.write = function (from, options) {
      isFull ||= isMarked(from)
      if (isFull && Atomics.load(self.room, 0) === 0) throw new DOMException("full", "QuotaExceededError")
      return write.call(this, from, options)
    }`,
    `
    addEventListener("message", (event) => {
      if (!event.data.room) return
      event.stopImmediatePropagation()
      self.room = event.data.room
    })`,
  )
  worker.postMessage({ room })
  return worker
}
/** Once it was given the marked text, each write and each flush takes this long. */
export const slowDisk = (ms: number): Worker =>
  changedDisk(`
    let isSlow = false
    const pause = () => {
      if (isSlow) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms})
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
