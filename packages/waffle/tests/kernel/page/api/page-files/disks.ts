/** Disk Workers that go wrong in a way that the test chooses. */
import { volumeLock } from "../life/in-page.ts"
import { MARK } from "../life/tools.ts"

const CHANNEL = "played-disk"
/** How long `fullForAWhile` has no room. */
export const FULL_MS = 1_000

/**
 * The real disk Worker, with a change made before it opens anything. In `change`, `say()` tells the test. The Worker itself
 * sleeps without hearing anybody, so `isMarked` looks for the test's text in what it writes.
 */
function playedDisk(change: string): () => Worker {
  const script = `
    import ${JSON.stringify(new URL("/disk-worker.js", globalThis.location?.href ?? "http://nowhere").href)}
    const channel = new BroadcastChannel(${JSON.stringify(CHANNEL)})
    const say = () => channel.postMessage("")
    const { prototype } = FileSystemSyncAccessHandle
    const { write } = prototype
    const isMarked = (from) => new TextDecoder().decode(from.slice()).includes(${JSON.stringify(MARK)})
    ${change}`
  return () => started(script)
}
export function started(script: string): Worker {
  const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }))
  return new Worker(url, { type: "module" })
}
/** Ends by itself as soon as it asks for a file. It has said its first word by then, so the page hears of the end at once. */
export const endsAtStart = playedDisk(`
  FileSystemDirectoryHandle.prototype.getFileHandle = () => {
    close()
    return new Promise(() => {})
  }`)
/** The browser never answers when it asks for the site's files. */
export const getsNoFolder = playedDisk(`
  StorageManager.prototype.getDirectory = () => {
    say()
    return new Promise(() => {})
  }`)
/** From the marked text on, the device takes nothing any more. */
export const takesNothing = playedDisk(`
  let isGone = false
  prototype.write = function (from, options) {
    isGone ||= isMarked(from)
    if (isGone) throw new DOMException("the device is gone", "UnknownError")
    return write.call(this, from, options)
  }`)
/** Once it was given the marked text, it is full for a second. */
export const fullForAWhile = playedDisk(`
  let fullUntil
  prototype.write = function (from, options) {
    if (isMarked(from)) fullUntil ??= performance.now() + ${FULL_MS}
    if (fullUntil === undefined || performance.now() > fullUntil) return write.call(this, from, options)
    throw new DOMException("full", "QuotaExceededError")
  }`)
/** Settled as soon as a disk Worker of these says something. */
export function whenDiskSays(): Promise<void> {
  const channel = new BroadcastChannel(CHANNEL)
  return new Promise((resolve) => {
    channel.onmessage = () => {
      channel.close()
      resolve()
    }
  })
}

export const isTaken = async (volume: string): Promise<boolean> => {
  const { held = [] } = await navigator.locks.query()
  return held.some(({ name }) => name === volumeLock(volume))
}
