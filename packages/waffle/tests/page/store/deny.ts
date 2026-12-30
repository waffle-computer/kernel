/// <reference lib="webworker" />
/** Takes from a Worker what a browser may refuse it. It has to run before the Worker's own code. */
import { SiteSign } from "../../../store/disk/site-sign.ts"
import { holdSign } from "./late-sign.ts"
import { type Gate, LARGE_WORDS, LAST_WORDS, Trouble } from "./trouble.ts"

const PAGE = 4096
const DENIED = "SecurityError"
const refusing = (error: string) => (): Promise<never> =>
  Promise.reject(new DOMException("the test refuses this", error))

type Request = (name: string, ...rest: unknown[]) => Promise<unknown>
/** `before` runs before each request for a lock whose name begins with `start`, and can refuse it. */
function guardLocks(start: string, before: () => Promise<void>): void {
  // Not on `navigator.locks`: WebKit may make that object anew.
  const locks = LockManager.prototype as unknown as { request: Request }
  const { request } = locks
  locks.request = async function (name, ...rest) {
    if (name.startsWith(start)) await before()
    return request.call(this, name, ...rest)
  }
}
function failLookup(error: string): void {
  StorageManager.prototype.getDirectory = refusing(error)
}
/** Does one of the pages of `bytes` begin with `words`? */
function hasPage(bytes: Uint8Array, words: Uint8Array): boolean {
  for (let at = 0; at < bytes.length; at += PAGE)
    if (words.every((byte, i) => bytes[at + i] === byte)) return true
  return false
}
const { promise: gate, resolve: setGate } = Promise.withResolvers<Gate>()
/** The same for whoever cannot wait for it. */
let given: Gate | undefined
void gate.then((all) => (given = all))
/** Snapshot the Worker's actual lookup at the gate, before a late answer can change it. */
let sign: SiteSign | undefined
function observeSign(onFound = (): void => {}): void {
  const find = SiteSign.find
  // Keep the same factory alive until the Worker asks. WebKit can otherwise replace the patched object.
  const databases = indexedDB
  SiteSign.find = async (site = databases, mostMs) => {
    sign = await find(site, mostMs)
    void sign?.found.then(onFound)
    return sign
  }
}
function tellFound(): void {
  void gate.then(({ gate: port }) => port.postMessage(sign?.isFound))
}
function askAfterGo(): void {
  observeSign()
  const { show } = holdSign()
  void gate.then(({ gate: port }) => (port.onmessage = show))
}
/** The Worker asks for its file only once it knows the sign. A busy browser may tell that after a clear, and it is the new one then. */
function openSigned(): void {
  observeSign()
  const { prototype } = FileSystemFileHandle
  const { createSyncAccessHandle } = prototype
  prototype.createSyncAccessHandle = async function () {
    await sign?.found
    return createSyncAccessHandle.call(this)
  }
}
/** Only the first call waits. */
let hasPaused = false
async function pause(): Promise<void> {
  if (hasPaused) return
  hasPaused = true
  const { gate: port } = await gate
  await new Promise((resolve) => {
    port.onmessage = resolve
    port.postMessage(sign?.isFound)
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
/** Hold the handle across a clear, before the Worker can check its size. */
function pauseOnceOpen(late: boolean): void {
  observeSign()
  if (late) holdSign(new Promise(() => {}))
  const { prototype } = FileSystemFileHandle
  const { createSyncAccessHandle } = prototype
  prototype.createSyncAccessHandle = async function () {
    const handle = await createSyncAccessHandle.call(this)
    if (!late) await sign?.found
    await pause()
    return handle
  }
}
/** What the browser says of the first file that it refuses comes late. */
function pauseAtRefusal(): void {
  const { prototype } = FileSystemFileHandle
  const { createSyncAccessHandle } = prototype
  prototype.createSyncAccessHandle = async function () {
    try {
      return await createSyncAccessHandle.call(this)
    } catch (error) {
      await pause()
      throw error
    }
  }
}
/** The names of the files come one by one. The test waits before it asks for the first one, or once it has that. */
function pauseAtNames(isAsked: boolean): void {
  const { prototype } = FileSystemDirectoryHandle as unknown as {
    prototype: { keys(): AsyncIterableIterator<string> }
  }
  const { keys } = prototype
  prototype.keys = async function* () {
    if (!isAsked) await pause()
    for await (const name of keys.call(this)) {
      await pause()
      yield name
    }
  }
}
/** How often a Worker that stands still looks whether it may go on. */
const STILL_MS = 10
/** Only once, and only when the page has a gate for it. */
function standStill(): void {
  if (hasPaused || !given) return
  hasPaused = true
  given.gate.postMessage(sign?.isFound)
  while (Atomics.load(given.room, 0) === 0) Atomics.wait(given.room, 0, 0, STILL_MS)
}
function pauseInRead(): void {
  const { read } = FileSystemSyncAccessHandle.prototype
  FileSystemSyncAccessHandle.prototype.read = function (into, options) {
    standStill()
    return read.call(this, into, options)
  }
}
function pauseInSave(): void {
  const { write, flush } = FileSystemSyncAccessHandle.prototype
  const words = new TextEncoder().encode(LAST_WORDS)
  let areWritten = false
  FileSystemSyncAccessHandle.prototype.write = function (from, options) {
    areWritten ||= hasPage(from as Uint8Array, words)
    return write.call(this, from, options)
  }
  FileSystemSyncAccessHandle.prototype.flush = function () {
    flush.call(this)
    if (areWritten) standStill()
  }
}
function pauseInClose(): void {
  const { close } = FileSystemSyncAccessHandle.prototype
  FileSystemSyncAccessHandle.prototype.close = function () {
    standStill()
    close.call(this)
  }
}
const full = (): Error => new DOMException("the test's disk is full", "QuotaExceededError")
/** From the last words on nothing is written, until there is room. */
function fillDisk(): void {
  const { write, flush, truncate, getSize } = FileSystemSyncAccessHandle.prototype
  const words = new TextEncoder().encode(LAST_WORDS)
  let isFull = false
  let areWritten = false
  const refuseIf = (needsRoom: boolean): void => {
    if (isFull && needsRoom && given && Atomics.load(given.room, 0) === 0) throw full()
  }
  FileSystemSyncAccessHandle.prototype.write = function (from, options) {
    const areHere = hasPage(from as Uint8Array, words)
    isFull ||= areHere
    refuseIf(true)
    areWritten ||= areHere
    return write.call(this, from, options)
  }
  FileSystemSyncAccessHandle.prototype.truncate = function (size) {
    refuseIf(size > getSize.call(this))
    truncate.call(this, size)
  }
  FileSystemSyncAccessHandle.prototype.flush = function () {
    flush.call(this)
    if (areWritten) given?.gate.postMessage(undefined)
  }
}
function refuseGrowth(): void {
  const { truncate, getSize } = FileSystemSyncAccessHandle.prototype
  FileSystemSyncAccessHandle.prototype.truncate = function (size) {
    if (size > getSize.call(this)) throw full()
    truncate.call(this, size)
  }
}
/** The programs of a case, which also wait for reads, are done long before a deletion that needs dozens of them. */
const READ_MS = 150
function slowReads(): void {
  const { read } = FileSystemSyncAccessHandle.prototype
  const never = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  FileSystemSyncAccessHandle.prototype.read = function (into, options) {
    // Not at all once `room` is 1.
    Atomics.wait(given?.room ?? never, 0, 0, READ_MS)
    if (given) Atomics.add(given.reads, 0, 1)
    return read.call(this, into, options)
  }
}
function countReads(): void {
  const { read } = FileSystemSyncAccessHandle.prototype
  const words = new TextEncoder().encode(LARGE_WORDS)
  FileSystemSyncAccessHandle.prototype.read = function (into, options) {
    const length = read.call(this, into, options)
    if (given && hasPage(into as Uint8Array, words)) Atomics.add(given.reads, 0, 1)
    return length
  }
}
/** Hold the answer through startup, even when starting takes longer than the delay. */
const SIGN_MS = 4000
async function releaseAfterStop(): Promise<void> {
  const { gate: port } = await gate
  await new Promise<void>((resolve) => {
    port.onmessage = () => setTimeout(resolve, SIGN_MS)
  })
}
const directories = FileSystemDirectoryHandle.prototype
const troubles: Readonly<Record<Trouble, () => void>> = {
  [Trouble.NO_DIRECTORY]: () => failLookup(DENIED),
  [Trouble.NO_HANDLES]: () => {
    delete (FileSystemFileHandle.prototype as Partial<FileSystemFileHandle>).createSyncAccessHandle
  },
  [Trouble.NO_VOLUME_LOCK]: () => guardLocks("volume:", refusing(DENIED)),
  [Trouble.NO_LIFE_LOCK]: () => guardLocks("disk:", refusing(DENIED)),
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
  [Trouble.FULL]: fillDisk,
  [Trouble.NO_GROWTH]: refuseGrowth,
  [Trouble.SLOW]: slowReads,
  [Trouble.COUNTED]: countReads,
  [Trouble.PAUSE_ROOT]: () => pauseAt(StorageManager.prototype, "getDirectory"),
  [Trouble.PAUSE_LOCK]: () => guardLocks("volume:", pause),
  [Trouble.PAUSE_COMPARE]: () => pauseAt(FileSystemHandle.prototype, "isSameEntry"),
  [Trouble.PAUSE_NAMES]: () => pauseAtNames(false),
  [Trouble.PAUSE_NAMED]: () => {
    observeSign()
    pauseAtNames(true)
  },
  [Trouble.PAUSE_FILE]: () => pauseAt(directories, "getFileHandle"),
  [Trouble.PAUSE_OPEN]: () => pauseAt(FileSystemFileHandle.prototype, "createSyncAccessHandle"),
  [Trouble.PAUSE_OPENED]: () => pauseOnceOpen(false),
  [Trouble.PAUSE_OPENED_LATE]: () => pauseOnceOpen(true),
  [Trouble.PAUSE_HELD]: () => {
    pauseAtRefusal()
    openSigned()
  },
  [Trouble.PAUSE_READ]: () => {
    pauseInRead()
    openSigned()
  },
  [Trouble.PAUSE_SAVE]: pauseInSave,
  [Trouble.PAUSE_CLOSE]: pauseInClose,
  [Trouble.SIGN_FOUND]: () => observeSign(tellFound),
  [Trouble.SIGN_AFTER_GO]: askAfterGo,
  [Trouble.LATE_SIGN]: () => {
    observeSign()
    holdSign(releaseAfterStop())
    pauseInClose()
  },
}
// Before the Worker's own listener, which takes every message for its setup.
addEventListener("message", (event: MessageEvent<Partial<Gate>>) => {
  if (!event.data.gate) return
  event.stopImmediatePropagation()
  setGate(event.data as Gate)
})
troubles[self.name as Trouble]()
