/**
 * A page's disk Worker. How it takes the volume's lock and its file, when it saves, and how it lets go and comes back are the
 * kernel's own. What it saves is one record, which says who has written it and on which record it builds.
 */
import type {
  FromDisk,
  GoAhead,
  OwnDiskSetup,
  TellStage,
} from "../../../kernel/page/disk-messages.ts"
import { lookFirst, openOwn, takeAgain } from "../../../kernel/page/disk-open.ts"
import { STORE_OWNER } from "../../../kernel/page/disk-sleep.ts"
import { troubleOf } from "../../../kernel/page/disk-trouble.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { type DiskFile, HandleLost, SiteCleared } from "../../../store/disk/disk-file.ts"
import { type DiskSleep, type OpenFile, runDisk } from "../../../store/disk/disk-loop.ts"
import { NO_ERROR } from "../../../store/disk/head-values.ts"
import { holdLife } from "../../../store/disk/disk-watch.ts"
import { hasUnsaved } from "../../../store/disk/unsaved.ts"
import { isTaken } from "../../../store/disk/web-locks.ts"
import { DiskState, END, Head } from "../../../kernel/tables/store.ts"
import { beginSave, endSave } from "./light-tables.ts"
import { AT, type DiskSetup } from "./protocol.ts"

/** Its own number, that of the record before it, and how many changes it has. */
const RECORD_WORDS = 3
const NOTHING = 0
/** So many flushes the first save of a mount needs before it. */
const AHEAD = 2

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const newNumber = (): number => crypto.getRandomValues(new Int32Array(1))[0]! | 1

/** In place of a volume. */
class OneRecord {
  /** What this Worker has read or written last. */
  private last: Int32Array
  /** Flushes that are left to make before the first save. */
  private ahead = AHEAD
  constructor(
    private readonly w: Int32Array,
    private readonly file: DiskFile,
    private readonly device: DiskSetup,
  ) {
    this.last = this.read()
  }
  private read(): Int32Array {
    const record = new Int32Array(RECORD_WORDS)
    this.file.read(new Uint8Array(record.buffer), { at: 0 })
    return record
  }
  private write(record: Int32Array): void {
    this.file.write(new Uint8Array(record.buffer), { at: 0 })
    this.file.flush()
  }
  isStillMine(): boolean {
    return this.read()[0] === this.last[0]
  }
  async save(): Promise<void> {
    if (Atomics.load(this.w, Head.DIRTY_INODES) === END) return
    const record = Int32Array.of(newNumber(), this.last[0]!, beginSave(this.w))
    this.device.saving(true)
    await pause(this.device.workMs())
    this.device.saving(false)
    this.write(record)
    this.last = record
    this.ahead = 0
    endSave(this.w)
  }
  get isUnsettled(): boolean {
    return this.ahead > 0 && this.last[0] !== NOTHING
  }
  /** The record that this mount has found goes along as it was. */
  flushAhead(): void {
    this.write(this.last)
    this.ahead--
  }
  answer(want: number): void {
    Atomics.store(this.w, Head.SYNC_DONE, want)
    Atomics.notify(this.w, Head.SYNC_DONE)
  }
  // Nothing of this ever has to be done for a volume of one record.
  readonly at = AT
  readonly space = { isMostOutdated: false }
  readonly retries = { waitsForNews: false, hasNews: false, at: Infinity, restUntil: 0 }
  readonly isTight = false
  readonly isGathering = false
  readonly isRefusing = false
  readonly isRefused = false
  readonly refusal = NO_ERROR
  readonly isShortOfFree = false
  readonly canSaveNow = true
  /** A change is one step here, so nobody is ever in the middle of one. No file loses its name. */
  listen(isSaving: boolean): boolean {
    const isLate = isSaving || hasUnsaved({ w: this.w, at: AT })
    Atomics.store(this.w, Head.DISK_IDLE, isLate ? DiskState.AWAKE : DiskState.IDLE)
    return isLate
  }
  step = (): boolean => false
  serveLoads = (): boolean => false
  learnRoom(): void {}
  leftAnew(): void {}
}

export function serve(port: MessagePort, device: DiskSetup): void {
  const going = Promise.withResolvers<void>()
  const post = (message: FromDisk): void => port.postMessage(message)
  port.onmessage = ({ data }: MessageEvent<OwnDiskSetup | GoAhead>) => {
    if ("goAhead" in data) going.resolve()
    else void work(data, { ...device, post, going: going.promise })
  }
}
interface Around extends DiskSetup {
  readonly post: (message: FromDisk) => void
  readonly going: Promise<void>
}
/** As `disk-worker.ts` does it. */
async function work(setup: OwnDiskSetup, { post, going, ...device }: Around): Promise<void> {
  const { memory, at, name, life, pageLock, patience } = setup
  const tellStage: TellStage = (stage, detail) => post({ stage, detail })
  const w = new Int32Array(memory)
  try {
    const look = await lookFirst()
    if (!(await isTaken(navigator.locks, pageLock))) return post({ otherLocks: true })
    await holdLife(life)
    post({ here: true })
    device.spoken()
    const { file, giveBack: giveFirst } = await openOwn(look)(name, patience, tellStage)
    let giveBack = giveFirst
    await going
    await pause(device.workMs())
    const disk = await mount(file, () => new OneRecord(w, file, device))
    post({ ready: 0, lostSince: undefined })
    await runDisk({
      w,
      at,
      owner: STORE_OWNER,
      disk: disk as unknown as SharedDisk,
      file,
      sleep: rest(w, device) as unknown as DiskSleep,
      takeLock: async (signal) => void (giveBack = await takeAgain(name, signal)),
      giveLockBack: () => giveBack(),
    })
  } catch (error) {
    post({ trouble: troubleOf(error) })
  }
}
/** The browser can end the open file meanwhile. As `readWithRetries` does it. */
async function mount(file: OpenFile, open: () => OneRecord): Promise<OneRecord> {
  try {
    return open()
  } catch (error) {
    if (!(error instanceof HandleLost)) throw error
  }
  if (!(await file.reopen())) throw new SiteCleared()
  return mount(file, open)
}
/** The Worker's sleep, which gives its turn away. See `AWAITS` in `suite.ts`. Nothing of the browser reaches it meanwhile. */
const rest =
  (w: Int32Array, { sleeps }: DiskSetup) =>
  async (wake: number, limitMs: number): Promise<void> => {
    sleeps(true)
    await Atomics.waitAsync(w, Head.DISK_WAKE, wake, limitMs).value
    sleeps(false)
  }
