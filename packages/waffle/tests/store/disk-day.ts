/**
 * The disk Worker's loop and a program in one thread, on a clock that only moves while the Worker sleeps. So a test can say
 * at which millisecond something is saved, and minutes pass at once.
 */
import { expect, spyOn } from "bun:test"
import { Head } from "../../kernel/tables/store.ts"
import type { PageLoader } from "../../store/disk/disk-loads.ts"
import { ROOT_INO } from "../../kernel/tables/files.ts"
import type { SharedDisk } from "../../store/disk/disk.ts"
import { type OpenFile, runDisk } from "../../store/disk/disk-loop.ts"
import type { StoreWords } from "../../store/disk/unsaved.ts"
import { MemoryFile } from "./memory-file.ts"
import { mounted, type Sizes } from "./mounted.ts"
import type { Programs } from "./programs.ts"

export const SIZES: Sizes = { inodes: 256, pages: 256 }
/** `performance.now()` is 0 in no Worker that has started. */
const STARTED_AT = 1000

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

/** Whoever changes the files. */
interface Changing extends StoreWords {
  onSync: () => number
  loader: PageLoader | undefined
  askSync(): number
  waitSync(ticket: number): number
}
export interface Day<Store = Programs> {
  readonly store: Store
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
export type DayProgram<Store = Programs> = (day: Day<Store>) => Generator<number, void>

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

/**
 * Runs both until the program is over. It fails when the disk Worker ends before that. That gets the volume's lock back after `inLine`:
 * another tab can have it for a long time, and the clock stands still meanwhile.
 */
export const liveDay = (
  file: LoopFile,
  program: DayProgram,
  inLine?: () => Promise<void>,
): Promise<void> => liveDayOf(mounted(file, SIZES), file, program, inLine)
/** The same for whoever changes the files in another way. */
export async function liveDayOf<Store extends Changing>(
  { store, disk }: { readonly store: Store; readonly disk: SharedDisk },
  file: LoopFile,
  program: DayProgram<Store>,
  inLine?: () => Promise<void>,
): Promise<void> {
  const { w, at } = store
  expect(disk.loader.names(ROOT_INO)).toBe(0)
  // The disk Worker sleeps during a call, so all it has to say is what it said before.
  store.loader = undefined
  store.onSync = () => 0 - Atomics.load(w, Head.FULL)
  const locks: LockNews[] = []
  const unsaved: (number | undefined)[] = []
  const now = (): number => clock.ms - STARTED_AT
  const spend = (ms: number): void => void (clock.ms += ms)
  const clock = new Clock(w, program({ store, w, file, locks, unsaved, now, spend }))
  const time = spyOn(performance, "now").mockImplementation(() => clock.ms)
  try {
    await runDisk({
      w,
      at,
      owner: disk.lock.owner,
      disk,
      file,
      sleep: clock.sleep,
      takeLock: async () => {
        if (inLine) await inLine()
        locks.push(LockNews.TAKEN)
      },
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
export function* synced(
  { store, w }: Day<Changing>,
  ticket = store.askSync(),
): Generator<number, number> {
  while (Atomics.load(w, Head.SYNC_DONE) - ticket < 0) yield 1
  return store.waitSync(ticket)
}

/** What a new page finds when the power fails now, and nothing is kept that was not flushed. */
export const afterPowerCut = (file: MemoryFile): Programs =>
  mounted(
    file.crashed(() => false),
    SIZES,
  ).store
