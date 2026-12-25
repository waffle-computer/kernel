/** Disk Workers that go wrong in a way that the test chooses, and somebody who keeps a volume's file open. */
import { MARK, volumeLock } from "../life/tools.ts"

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
function started(script: string): Worker {
  const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }))
  return new Worker(url, { type: "module" })
}
/** Ends by itself as soon as it asks for the volume's file. */
export const endsAtStart = playedDisk(`
  StorageManager.prototype.getDirectory = () => {
    close()
    return new Promise(() => {})
  }`)
/** The browser never answers when it asks for the site's files. */
export const getsNoFolder = playedDisk(`
  StorageManager.prototype.getDirectory = () => {
    say()
    return new Promise(() => {})
  }`)
/** Once it was given the marked text, no flush works. */
export const flushesNothing = playedDisk(`
  prototype.write = function (from, options) {
    if (isMarked(from))
      prototype.flush = () => { throw new DOMException("the device is gone", "UnknownError") }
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

/** Keeps the file of a volume open, as a page that is closing does, until the answer is called. */
export async function holdFileOf(volume: string): Promise<() => Promise<void>> {
  const worker = started(`
    const root = await navigator.storage.getDirectory()
    let handle
    for await (const name of root.keys())
      if (name.startsWith(${JSON.stringify(`${volume}.`)}))
        handle = await (await root.getFileHandle(name)).createSyncAccessHandle()
    onmessage = () => {
      handle.close()
      postMessage("closed")
    }
    postMessage(handle ? "held" : "there is no volume")`)
  const answer = (): Promise<unknown> =>
    new Promise((resolve) => (worker.onmessage = ({ data }) => resolve(data)))
  const first = await answer()
  if (first !== "held") throw new Error(String(first))
  return async () => {
    const closed = answer()
    worker.postMessage("close")
    await closed
    worker.terminate()
  }
}
export const isTaken = async (volume: string): Promise<boolean> => {
  const { held = [] } = await navigator.locks.query()
  return held.some(({ name }) => name === volumeLock(volume))
}
