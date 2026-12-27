/** What the browser cases about a runtime's life share: what a page has left, played disks and somebody who looks at it. */
import { pageSharedMemoryLedger } from "../../../../../memory/reservations.ts"
import { defaultSharedMemoryPlatform } from "../../../../../memory/platform.ts"
import type { PageView, Sight } from "../../../../../kernel/page/api/life/parking.ts"
import type { StartMachine } from "../../../../../kernel/page/api/page.ts"
import { createRuntime, runtimeAvailability } from "../../../../../kernel/page/api/start.ts"
import type { Runtime, RuntimeOptions } from "../../../../../runtime.ts"
import { Head } from "../../../core.ts"
import { sleep } from "../case.ts"
import { Connections } from "./connections.ts"
import { heldLocks, sh, volumeLock } from "./in-page.ts"

const LOOK_MS = 10
export const SETTLE_MS = 10_000
/** A wait that was ended stops its timer in the next turn. Shorter than any timer of the kernel that comes again. */
const TIMER_MS = 50
/** What a changed disk Worker looks for in what it has to write. */
export const MARK = "please go wrong here"
export const TICKS = "/tmp/ticks"
const SLOW_MS = 300
/** Longer than a disk Worker needs to see that the page is hidden, and to leave the line for its volume. */
const OUT_OF_LINE_MS = 200
/** Chromium lets a Worker go on that is busy when it is ended, for two seconds at most. */
const BUSY_MS = 1500
export const encoder = new TextEncoder()

/** Counts the page's timers that are still to come. */
export class Timers {
  private readonly running = new Map<number, number | undefined>()
  private readonly start = globalThis.setTimeout
  private readonly stop = globalThis.clearTimeout
  constructor() {
    const { running, start, stop } = this
    const count = <T extends readonly unknown[]>(
      work: (...given: T) => void,
      ms?: number,
      ...given: T
    ): number => {
      const timer: number = Number(
        start(() => {
          running.delete(timer)
          work(...given)
        }, ms),
      )
      running.set(timer, ms)
      return timer
    }
    globalThis.setTimeout = count as typeof setTimeout
    globalThis.clearTimeout = ((timer: number) => {
      running.delete(timer)
      stop(timer)
    }) as typeof clearTimeout
  }
  /** How long each of them was to take, in ms. */
  get pending(): readonly (number | undefined)[] {
    return Array.from(this.running.values())
  }
  /** A pause that isn't counted. */
  turn(ms: number): Promise<void> {
    const { start } = this
    return new Promise((resolve) => void start(resolve, ms))
  }
  end(): void {
    globalThis.setTimeout = this.start
    globalThis.clearTimeout = this.stop
  }
}
export const reserved = (): number =>
  pageSharedMemoryLedger(defaultSharedMemoryPlatform).snapshot().reservedBytes
/** Browsers end a Worker a moment after they were told to. */
export async function until(
  isTrue: () => boolean | Promise<boolean>,
  limitMs = SETTLE_MS,
): Promise<boolean> {
  for (const end = performance.now() + limitMs; performance.now() < end; await sleep(LOOK_MS))
    if (await isTrue()) return true
  return false
}
type Left = Record<string, unknown>
/** What `work` leaves behind in the page. Nothing is right. */
async function leftInPage(work: () => Promise<unknown>): Promise<Left> {
  // The runtime before this one may still have Workers that end.
  await until(() => reserved() === 0)
  const timers = new Timers()
  const connections = new Connections()
  try {
    await work()
    const left: Left = {}
    if (timers.pending.length > 0) await timers.turn(TIMER_MS)
    if (timers.pending.length > 0) left.timers = timers.pending
    if (runtimeAvailability().state !== "free") left.page = runtimeAvailability().state
    if (!(await until(async () => (await heldLocks()).length === 0))) left.locks = await heldLocks()
    if (!(await until(() => reserved() === 0))) left.bytes = reserved()
    if (!(await until(() => connections.left.length === 0))) left.connections = connections.left
    return left
  } finally {
    connections.end()
    timers.end()
  }
}

export type Created = Parameters<typeof createRuntime>
/** How cases start a runtime and see what is left of it. `../node/host.ts` has its own ways, without a page. */
export const here: { start?: StartMachine; leftBy: typeof leftInPage } = { leftBy: leftInPage }
export const leftBy = (work: () => Promise<unknown>): Promise<Left> => here.leftBy(work)
/** A page has one runtime at a time, so the one that every case gets has to go first. */
export async function withRuntime<T>(
  options: RuntimeOptions,
  work: (runtime: Runtime) => Promise<T>,
  start: Created[1] = here.start,
  view?: Created[2],
): Promise<T> {
  const runtime = createRuntime(options, start, view)
  try {
    return await work(runtime)
  } finally {
    await runtime.dispose()
  }
}
export const inVolume = (name: string, more: RuntimeOptions = {}): RuntimeOptions => ({
  ...more,
  filesystem: { storage: "opfs", name, ...more.filesystem },
})
/** What a changed disk Worker says when it hangs. */
const HANGS = "hangs"
const hanging = new EventTarget()
/**
 * The real disk Worker, with something changed before it opens a file. It belongs to the page whose `Made` this is. It says `HANGS` as
 * any Worker speaks to its page, which comes in every case: Chromium can lose what is said on a `BroadcastChannel` that the page has
 * just opened.
 */
function changedDisk(change: string, Made = Worker): Worker {
  const script = `
    import ${JSON.stringify(new URL("/disk-worker.js", location.href).href)}
    const { prototype } = FileSystemSyncAccessHandle
    const { write } = prototype
    const isMarked = (from) => new TextDecoder().decode(from.slice()).includes(${JSON.stringify(MARK)})
    ${change}`
  const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }))
  const worker = new Made(url, { type: "module" })
  // The kernel listens only after this, and must not hear a word that it doesn't know.
  worker.addEventListener("message", (event) => {
    if (event.data !== HANGS) return
    event.stopImmediatePropagation()
    hanging.dispatchEvent(new Event(HANGS))
  })
  return worker
}
/** Never comes back from writing the marked text. */
export const hangingDisk = (Made = Worker): Worker =>
  changedDisk(
    `
    prototype.write = function (from, options) {
      if (!isMarked(from)) return write.call(this, from, options)
      postMessage(${JSON.stringify(HANGS)})
      for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    }`,
    Made,
  )
/** Never comes back from its first write, so nothing is ever saved. */
export const deadDisk = (): Worker =>
  changedDisk(`
    prototype.write = () => {
      for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    }`)
/** Needs this long to write the marked text, and says when it begins. */
export const slowDisk = (): Worker =>
  changedDisk(`
    prototype.write = function (from, options) {
      if (isMarked(from)) {
        postMessage(${JSON.stringify(HANGS)})
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${SLOW_MS})
      }
      return write.call(this, from, options)
    }`)
/** Rests for so long after each write, so every save takes long although no write does. */
export const restingDisk = (restMs: number): Worker =>
  changedDisk(`
    prototype.write = function (from, options) {
      const count = write.call(this, from, options)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${restMs})
      return count
    }`)
export interface CutOff {
  /** So much is written before it, and no flush has covered that. */
  readonly bytes: number
  readonly times: number
  /** How long the disk rests after each write once that is over. */
  readonly laterMs: number
}
/**
 * It says `HANGS` after so many bytes, and that write ends only when the browser has begun to stop the page. So the file is closed in the
 * middle of a save, before its next write. Each write is taken whole: a disk that takes less of one is full.
 */
export const cutOffDisk = ({ bytes, times, laterMs }: CutOff): Worker =>
  changedDisk(`
    const { flush, close } = prototype
    let [left, uncovered, words] = [${times}, 0]
    addEventListener("message", ({ data: { memory, at } }) => {
      if (memory) words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    })
    const isStopped = () => Atomics.load(words, ${Head.PAGE_STOPPED}) !== 0
    const whenStopped = () => {
      const end = performance.now() + ${SETTLE_MS}
      while (!isStopped() && performance.now() < end) Atomics.wait(words, ${Head.PAGE_STOPPED}, 0, ${LOOK_MS})
    }
    prototype.write = function (from, options) {
      const count = write.call(this, from, options)
      uncovered += count
      if (left === 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${laterMs})
      else if (uncovered >= ${bytes}) {
        left--
        postMessage(${JSON.stringify(HANGS)})
        whenStopped()
      }
      return count
    }
    prototype.flush = function () {
      flush.call(this)
      uncovered = 0
    }
    prototype.close = function () {
      uncovered = 0
      return close.call(this)
    }`)
/** The same as `slowDisk`, but in its own time that costs nothing: its clock stands still until it closes the file. */
export const timelessDisk = (): Worker =>
  changedDisk(`
    const { now } = performance
    const { close } = prototype
    prototype.write = function (from, options) {
      if (isMarked(from)) {
        const met = performance.now()
        performance.now = () => met
        postMessage(${JSON.stringify(HANGS)})
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${SLOW_MS})
      }
      return write.call(this, from, options)
    }
    prototype.close = function () {
      performance.now = now
      return close.call(this)
    }`)
/**
 * Once it has the volume's lock back after it wrote the marked text, it says "opens" and waits until the page answers that it is
 * hidden again. Later it says "busy", and for a while the browser can't end it.
 */
export const lateDisk = (): Worker =>
  changedDisk(`
    let isMet = false
    prototype.write = function (from, options) {
      isMet ||= isMarked(from)
      return write.call(this, from, options)
    }
    const files = FileSystemFileHandle.prototype
    const { createSyncAccessHandle } = files
    files.createSyncAccessHandle = async function () {
      if (!isMet) return createSyncAccessHandle.call(this)
      const page = new BroadcastChannel(${JSON.stringify(MARK)})
      const hidden = new Promise((resolve) => page.onmessage = resolve)
      page.postMessage("opens")
      await hidden
      await new Promise((resolve) => setTimeout(resolve, ${OUT_OF_LINE_MS}))
      page.postMessage("busy")
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${BUSY_MS})
      return createSyncAccessHandle.call(this)
    }`)
/** Settled as soon as the next one hangs. */
export const whenDiskHangs = (): Promise<unknown> =>
  new Promise((resolve) => hanging.addEventListener(HANGS, resolve, { once: true }))
/** Has no room any more once it was given the marked text. */
export const fullDisk = (): Worker =>
  changedDisk(`
    let isFull = false
    prototype.write = function (from, options) {
      isFull ||= isMarked(from)
      if (isFull) throw new DOMException("full", "QuotaExceededError")
      return write.call(this, from, options)
    }`)
/** Fails in the flush after the marked text. `keeps`: the file has everything that was written for that flush, and else nothing of it. */
export const failingDisk = (keeps: boolean): Worker =>
  changedDisk(`
    const { flush } = prototype
    let isMet = false
    prototype.write = function (from, options) {
      isMet ||= isMarked(from)
      return isMet && !${keeps} ? from.byteLength : write.call(this, from, options)
    }
    prototype.flush = function () {
      if (isMet) throw new DOMException("the device fails", "UnknownError")
      return flush.call(this)
    }`)
/** Nobody has the volume, so the page has given it away. */
export const isVolumeFree = async (name: string): Promise<boolean> =>
  !(await heldLocks()).includes(volumeLock(name))

/** Somebody waits for the volume. */
export async function isInLine(name: string): Promise<boolean> {
  const { pending = [] } = await navigator.locks.query()
  return pending.some((lock) => lock.name === volumeLock(name))
}

/** Somebody who looks at the page, played by the test. */
export class Eyes implements PageView {
  private listener: (sight: Sight) => void = () => {}
  isHidden = (): boolean => false
  isStoppedWhenHidden = (): boolean => true
  /** So long it waits for the last save when it is left. */
  constructor(readonly lastSaveMs?: number) {}
  listen(listener: (sight: Sight) => void): () => void {
    this.listener = listener
    return () => (this.listener = () => {})
  }
  see(sight: Sight): void {
    this.listener(sight)
  }
}
export const printed = (name: string, script: string): Promise<string> =>
  withRuntime(inVolume(name), (runtime) => sh(runtime, script))
