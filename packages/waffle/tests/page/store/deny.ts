/// <reference lib="webworker" />
/** Takes from a Worker what a browser may refuse it. It has to run before the Worker's own code. */
import { type Gate, LAST_WORDS, Trouble } from "./trouble.ts"

const PAGE = 4096
const DENIED = "SecurityError"
const refusing = (error: string) => (): Promise<never> =>
  Promise.reject(new DOMException("the test refuses this", error))

function denyLocks(start: string): void {
  const { locks } = navigator
  const request = locks.request.bind(locks) as (...args: unknown[]) => Promise<unknown>
  locks.request = ((name: string, ...rest: unknown[]) =>
    name.startsWith(start) ? refusing(DENIED)() : request(name, ...rest)) as LockManager["request"]
}
function failLookup(error: string): void {
  navigator.storage.getDirectory = refusing(error)
}
/** Does one of the pages of `bytes` begin with `words`? */
function hasPage(bytes: Uint8Array, words: Uint8Array): boolean {
  for (let at = 0; at < bytes.length; at += PAGE)
    if (words.every((byte, i) => bytes[at + i] === byte)) return true
  return false
}
const { promise: gate, resolve: setGate } = Promise.withResolvers<MessagePort>()
/** Only the first call waits. */
let hasPaused = false
async function pause(): Promise<void> {
  if (hasPaused) return
  hasPaused = true
  const port = await gate
  await new Promise((resolve) => {
    port.onmessage = resolve
    port.postMessage(undefined)
  })
}
type Later = (...args: never[]) => Promise<unknown>
/** `method` of `owner` waits for the page the first time. */
function pauseAt<Name extends string>(owner: Record<Name, Later>, method: Name): void {
  const usual = owner[method]
  owner[method] = async function (this: unknown, ...args: never[]) {
    await pause()
    return usual.apply(this, args)
  }
}
/** The names of the files come one by one, and the first one waits. */
function pauseAtNames(): void {
  const { prototype } = FileSystemDirectoryHandle as unknown as {
    prototype: { keys(): AsyncIterableIterator<string> }
  }
  const { keys } = prototype
  prototype.keys = async function* () {
    await pause()
    yield* keys.call(this)
  }
}
const directories = FileSystemDirectoryHandle.prototype
const troubles: Readonly<Record<Trouble, () => void>> = {
  [Trouble.NO_DIRECTORY]: () => failLookup(DENIED),
  [Trouble.NO_HANDLES]: () => {
    delete (FileSystemFileHandle.prototype as Partial<FileSystemFileHandle>).createSyncAccessHandle
  },
  [Trouble.NO_VOLUME_LOCK]: () => denyLocks("volume:"),
  [Trouble.NO_LIFE_LOCK]: () => denyLocks("disk:"),
  [Trouble.LOOKUP_NOT_READABLE]: () => failLookup("NotReadableError"),
  [Trouble.LOOKUP_ABORTED]: () => failLookup("AbortError"),
  [Trouble.LOOKUP_NO_ROOM]: () => failLookup("QuotaExceededError"),
  [Trouble.UNREADABLE]: () => {
    FileSystemSyncAccessHandle.prototype.read = () => {
      throw new DOMException("the device fails", "InvalidStateError")
    }
  },
  [Trouble.NO_FLUSH]: () => {
    const { write, flush } = FileSystemSyncAccessHandle.prototype
    const words = new TextEncoder().encode(LAST_WORDS)
    let isBroken = false
    FileSystemSyncAccessHandle.prototype.write = function (from, options) {
      isBroken ||= hasPage(from as Uint8Array, words)
      return write.call(this, from, options)
    }
    FileSystemSyncAccessHandle.prototype.flush = function () {
      if (isBroken) throw new DOMException("the device fails", "InvalidStateError")
      flush.call(this)
    }
  },
  [Trouble.PAUSE_ROOT]: () => pauseAt(StorageManager.prototype, "getDirectory"),
  [Trouble.PAUSE_LOCK]: () => {
    const { locks } = navigator
    const request = locks.request.bind(locks) as (...args: unknown[]) => Promise<unknown>
    locks.request = (async (name: string, ...rest: unknown[]) => {
      if (name.startsWith("volume:")) await pause()
      return request(name, ...rest)
    }) as LockManager["request"]
  },
  [Trouble.PAUSE_COMPARE]: () => pauseAt(FileSystemHandle.prototype, "isSameEntry"),
  [Trouble.PAUSE_NAMES]: pauseAtNames,
  [Trouble.PAUSE_FILE]: () => pauseAt(directories, "getFileHandle"),
  [Trouble.PAUSE_OPEN]: () => pauseAt(FileSystemFileHandle.prototype, "createSyncAccessHandle"),
}
// Before the Worker's own listener, which takes every message for its setup.
addEventListener("message", (event: MessageEvent<Partial<Gate>>) => {
  if (!event.data.gate) return
  event.stopImmediatePropagation()
  setGate(event.data.gate)
})
troubles[globalThis.name as Trouble]()
