/**
 * The disk Worker's loop and a program in one thread, on a clock that only moves while the Worker sleeps. So a test can say
 * at which millisecond something is saved, and minutes pass at once.
 */
import { expect, spyOn } from "bun:test"
import {
  Head,
  layoutOf,
  newStat,
  OpenFlag,
  PAGE,
  ROOT_INO,
  SharedStore,
  type StoreSizes,
} from "../kernel/core.ts"
import { type OpenFile, runDisk } from "../../store/disk/disk-loop.ts"
import { openVolume } from "../../store/disk/volume.ts"
import { MemoryFile } from "./memory-file.ts"
import { mounted } from "./mounted.ts"

const DISK = 9
const PROGRAM = 1
export const SIZES: StoreSizes = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
/** `performance.now()` is 0 in no Worker that has started. */
const STARTED_AT = 1000
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const NEW_MODE = 0o644

/** A `MemoryFile` as the loop wants it: it can be closed and opened again. */
export class LoopFile extends MemoryFile implements OpenFile {
  isLost = false
  async isSiteKept(): Promise<boolean> {
    return true
  }
  async isCurrent(): Promise<boolean> {
    return !this.isLost
  }
  async reopen(): Promise<boolean> {
    this.isLost = false
    return true
  }
  override close(): void {
    this.isLost = true
  }
}

/** What happened to the volume's lock. */
export const LockNews = { GIVEN: "given", TAKEN: "taken" } as const
export type LockNews = (typeof LockNews)[keyof typeof LockNews]

export interface Day {
  readonly store: SharedStore
  readonly w: Int32Array
  readonly file: LoopFile
  readonly locks: readonly LockNews[]
  /** What the page hears about changes that are not saved: an error number, or `undefined` once all is well again. */
  readonly unsaved: readonly (number | undefined)[]
  /** Milliseconds since the beginning. */
  now(): number
  /** The disk Worker is at work for so long. */
  spend(ms: number): void
}
/** Each value is how many milliseconds pass before the program goes on. */
export type DayProgram = (day: Day) => Generator<number, void>

class ProgramOver extends Error {}

/** The program's side of the day: it runs while the disk Worker sleeps. */
class Clock {
  ms = STARTED_AT
  private nextAt = STARTED_AT
  constructor(
    private readonly w: Int32Array,
    private readonly steps: Generator<number, void>,
  ) {}
  /** As the disk Worker sleeps: until somebody wakes it, or for `limitMs`. */
  readonly sleep = (wake: number, limitMs: number): void => {
    const end = this.ms + limitMs
    while (Atomics.load(this.w, Head.DISK_WAKE) === wake) {
      this.ms = Math.max(this.ms, Math.min(end, this.nextAt))
      if (this.ms >= end) return
      this.goOn()
    }
  }
  private goOn(): void {
    const { value, done } = this.steps.next()
    if (done) throw new ProgramOver()
    this.nextAt = this.ms + value
  }
}

/** Runs both until the program is over. It fails when the disk Worker ends before that. */
export async function liveDay(file: LoopFile, program: DayProgram): Promise<void> {
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK, file)
  expect(disk.loader.names(ROOT_INO)).toBe(0)
  const w = new Int32Array(memory)
  const locks: LockNews[] = []
  const unsaved: (number | undefined)[] = []
  const store = new SharedStore(memory, at, PROGRAM)
  const now = (): number => clock.ms - STARTED_AT
  const spend = (ms: number): void => void (clock.ms += ms)
  const clock = new Clock(w, program({ store, w, file, locks, unsaved, now, spend }))
  const time = spyOn(performance, "now").mockImplementation(() => clock.ms)
  try {
    await runDisk({
      w,
      at,
      owner: DISK,
      disk,
      file,
      sleep: clock.sleep,
      takeLock: async () => void locks.push(LockNews.TAKEN),
      giveLockBack: async () => void locks.push(LockNews.GIVEN),
      onUnsaved: (refusal) => void unsaved.push(refusal),
    })
  } catch (error) {
    if (!(error instanceof ProgramOver)) throw error
  } finally {
    time.mockRestore()
  }
}

/** Waits until the disk has answered, and answers what a program would hear. */
export function* synced({ store }: Day, ticket = store.askSync()): Generator<number, number> {
  while (Atomics.load(store.w, Head.SYNC_DONE) - ticket < 0) yield 1
  return store.waitSync(ticket)
}

/** Writes a file of so many pages with one value in every byte. Answers the number of bytes, or the error below 0. */
export function put(store: SharedStore, path: string, value: number, pages = 1): number {
  const handle = store.open(ROOT_INO, path, NEW, NEW_MODE)
  if (handle < 0) return handle
  const wrote = store.write(handle, new Uint8Array(pages * PAGE).fill(value), 0)
  store.close(handle)
  return wrote
}
/** The value in every byte, the error below 0, or `NaN` when the bytes differ. */
export function valueOf(store: SharedStore, path: string): number {
  const handle = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (handle < 0) return handle
  const into = new Uint8Array(store.size(handle))
  const count = store.read(handle, into, 0)
  store.close(handle)
  const [first = NaN] = into
  return count === into.length && into.every((byte) => byte === first) ? first : NaN
}
/** The size of a file, or the error below 0. */
export function sizeOf(store: SharedStore, path: string): number {
  const stat = newStat()
  const errno = store.stat(ROOT_INO, path, true, stat)
  return errno < 0 ? errno : stat.size
}
/** What a new page finds when the power fails now, and nothing is kept that was not flushed. */
export const afterPowerCut = (file: MemoryFile): SharedStore =>
  mounted(
    file.crashed(() => false),
    SIZES,
  ).store
