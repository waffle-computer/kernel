/**
 * Tells of changes that a page has lost because it was closed, loaded again or ended while it was hidden, before the disk had them. That
 * page can't tell it any more, so it leaves a note in `localStorage`, and the next page with the same volume tells it.
 *
 * The volume decides, not the note. The note only names the last change that the page had. Whoever reads it looks whether the volume had
 * that one when it was opened. So a page can note its changes while they are still being saved, and a disk Worker that finishes after its
 * page makes nobody tell a loss that there isn't.
 *
 * A note stays as it was written. Its writer or its reader takes it away, and no key is used twice. So two pages can't undo what the
 * other one has written, although nothing keeps them from writing at the same time.
 */
import { fileState, isAway, isDiskGone } from "../../../store/disk/disk-hold.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import { hasUnsaved, lastChange, type StoreWords } from "../../../store/disk/unsaved.ts"
import { insist } from "../../../store/disk/web-locks.ts"
import { msOf, settledNsAt } from "../../../store/time.ts"
import { FileState, Head } from "../../core.ts"
import { TEMPORARY } from "../../late/start-names.ts"
import { ChangesLost } from "../disk-errors.ts"
import type { FoundVolume } from "../disk-messages.ts"

/** Each start throws away what is in there, so nobody has to hear that it is lost. */
const EMPTIED = TEMPORARY.path.slice(1)
/**
 * The first look into `localStorage` keeps the page until the browser has read all that the site has there, and with 5 MB that can
 * take longer than the whole start. So whatever a person waits for goes first.
 */
const LOOK_AFTER_MS = 1000
const Prefix = { NOTE: "waffle-unsaved:", MISSING: "waffle-missing:" } as const

interface Note {
  readonly volume: string
  /** Whether a save has ever brought the volume to the disk. */
  readonly isOnDisk: boolean
  /** The time of the last change, see `LastChange.time`. JSON has no numbers of this size. */
  readonly last: string
  /**
   * The page had given its file away before it saved this, so the volume can't have it. Somebody else may have written to the volume
   * meanwhile. It doesn't count when a commit has it whose flush has failed: then the volume may have it.
   */
  readonly isGivenUp: boolean
  /** All that was changed until then is on the disk, in ms since 1970. What came later may be. */
  readonly since: number
  /** When the page was left or hidden, by the computer's clock. */
  readonly left: number
}

/** What a page has of `localStorage`. */
export type NoteStorage = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">
/** Tells of each note that another page writes. */
export type HearNotes = (hear: (key: string) => void, over: AbortSignal) => void

/** What this needs of the browser's Web Locks. */
interface Locks {
  request(name: string, options: LockOptions, use: () => void): Promise<unknown>
}

export interface LostChangesOptions {
  readonly files: StoreWords
  readonly found: FoundVolume
  /** The name of the volume's file. */
  readonly volume: string
  /** The name of this runtime. Its disk Worker holds `lifeLock(life)`. */
  readonly life: string
  readonly onError: (error: unknown) => void
  readonly locks?: Locks
  readonly storage?: () => NoteStorage | null | undefined
  readonly hearNotes?: HearNotes
}

export class LostChanges {
  private readonly over = new AbortController()
  /** Undefined where the browser gives this page none. WebKit has none for a page that closes itself, unless it was asked before. */
  private readonly storage: NoteStorage | undefined
  /** Changes up to this time are of the start, and the next page makes them again. Undefined until that is over. */
  private startedAt: bigint | undefined
  private count = 0
  private ownKey: string | undefined
  private looking: ReturnType<typeof setTimeout> | undefined
  private hasLooked = false

  constructor(private readonly options: LostChangesOptions) {
    const { storage = () => globalThis.localStorage } = options
    // This reads nothing yet.
    this.storage = orNothing(storage) ?? undefined
  }

  // ---- The page that is left ----

  /** The start is over. From here on, changes are those of the page and its programs. */
  started(): void {
    this.startedAt = settledNsAt(this.options.files.w, Head.LATEST)
    this.looking = setTimeout(() => this.look(), LOOK_AFTER_MS)
  }
  /**
   * The page is left or hidden, and the browser may end it at any moment. It notes what isn't saved by now, instead of what it has noted
   * before. So it does this as soon as its last save has begun, and again when that is over or has had its time.
   */
  leaveNote(): void {
    this.look()
    const note = this.unsaved()
    if (!note) return this.back()
    const { volume, life } = this.options
    const key = `${Prefix.NOTE}${life}:${this.count++}:${volume}`
    // The one before goes only after this one is there. It is still right when there is no room for this one.
    if (!this.write(key, note)) return
    this.back()
    this.ownKey = key
  }
  private unsaved(): Note | undefined {
    const { files, found } = this.options
    const { w } = files
    // Asked first. The last save can end while the rest is looked at, and the file is given away then with all of it.
    const wasAway = isAway(w)
    // Most pages have saved everything. Only for the others it is worth to look where each file is.
    if (this.startedAt === undefined || hasFailed(w) || !hasUnsaved(files)) return undefined
    const { time, isUnsaved, mayBeThere } = lastChange(files, EMPTIED)
    if (!isUnsaved || time <= this.startedAt) return undefined
    return {
      volume: found.id,
      isOnDisk: !found.isNew || Atomics.load(w, Head.COMMITS) > 0,
      last: String(time),
      isGivenUp: wasAway && !mayBeThere,
      since: msOf(found.latest),
      left: Date.now(),
    }
  }
  /** Somebody has come back to this page, which has all of it. If somebody else has written to the volume meanwhile, it hears of that itself. */
  back(): void {
    if (this.ownKey !== undefined) this.remove(this.ownKey)
    this.ownKey = undefined
  }
  /** This page has its file again, and nobody has written to the volume. Those that had it meanwhile may have left a note. */
  reopened(): void {
    this.judgeAll()
  }
  /** Nothing is told any more. What isn't told yet is for the next page. Before the last save, see `look`. */
  end(): void {
    this.look()
    this.over.abort()
  }

  // ---- The next page ----

  /**
   * Looks for what other pages have noted, and hears of it from here on. A page that may be gone soon does so at once: when it has saved
   * something and nobody has looked, the next one would think that the volume has everything.
   */
  look(): void {
    if (this.hasLooked) return
    this.hasLooked = true
    clearTimeout(this.looking)
    const { files, hearNotes = hearOtherPages } = this.options
    // Another page may have this one's file, and save more. It hears of the note as well.
    const hasFile = (): boolean => fileState(files.w) === FileState.OPEN
    hearNotes((key) => void (hasFile() && this.judge(key)), this.over.signal)
    this.judgeAll()
  }

  private keys(): string[] {
    const { storage } = this
    if (!storage) return []
    return orNothing(() => Array.from(storage, (_, i) => storage.key(i) ?? "")) ?? []
  }
  private judgeAll(): void {
    for (const key of this.keys()) this.judge(key)
  }
  private judge(key: string): void {
    const { volume, life } = this.options
    const [writer, , noted] = key.slice(Prefix.NOTE.length).split(":")
    if (!key.startsWith(Prefix.NOTE) || noted !== volume || !writer || writer === life) return
    const note = this.read(key)
    const since = note && this.missingSince(key, note)
    if (!note || since === undefined) return this.remove(key)
    // This page may end before it can tell it, and the volume has later changes then.
    orNothing(() => this.storage?.setItem(missingKey(key), String(since)))
    // Later only when the clock was set back. The volume's times never go back.
    const from = Math.min(since, note.left)
    void this.tell(key, writer, new ChangesLost(decodeURIComponent(volume), from, note.left))
  }
  /** Changes after this time are missing. Undefined when none are. */
  private missingSince(key: string, note: Note): number | undefined {
    const told = orNothing(() => this.storage?.getItem(missingKey(key)))
    if (told && isTime(Number(told))) return Number(told)
    const { found } = this.options
    const isSame = note.volume === found.id
    // The site was cleared, or the volume erased. One that was never saved has left no volume, and the next page made a new one.
    const isReplaced = !note.isOnDisk && (found.isNew || note.isGivenUp)
    if (!isSame && !isReplaced) return undefined
    const latest = isSame ? found.latest : 0n
    if (latest < BigInt(note.last)) return msOf(latest)
    // Two pages that have changed the volume apart from each other can have the same times, once the clock was set back. So for a
    // page without its file no time says that the volume has the change. For one with its file it does, flushed or not.
    return note.isGivenUp ? note.since : undefined
  }
  /** Waits until the writer is gone for good. Until then somebody can come back to it, and it still has everything. */
  private async tell(key: string, writer: string, error: ChangesLost): Promise<void> {
    const { signal } = this.over
    const tellOnce = (): void => {
      if (signal.aborted || !this.read(key)) return
      this.remove(key)
      this.options.onError(error)
    }
    const { locks = navigator.locks } = this.options
    const asking = insist(() => locks.request(lifeLock(writer), { signal }, tellOnce), signal)
    // It ends with this runtime, or this page may have no locks. The note is still there for the next page.
    await asking.catch(() => {})
  }

  /** False when the browser has no room for it. */
  private write(key: string, note: Note): boolean {
    const { storage } = this
    if (!storage) return false
    return orNothing(() => (storage.setItem(key, JSON.stringify(note)), true)) ?? false
  }
  private read(key: string): Note | undefined {
    return orNothing(() => noteIn(this.storage?.getItem(key) ?? ""))
  }
  private remove(key: string): void {
    for (const each of [key, missingKey(key)]) orNothing(() => this.storage?.removeItem(each))
  }
}

const missingKey = (key: string): string => Prefix.MISSING + key.slice(Prefix.NOTE.length)
/** Its page was told of that, by the runtime itself. */
const hasFailed = (w: Int32Array): boolean =>
  isDiskGone(w) || fileState(w) === FileState.CHANGED || fileState(w) === FileState.CLEARED

/** Other scripts of the site can write into `localStorage` too, and a `Date` throws for a number that is no time. */
const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(new Date(value).getTime())
/** Throws when it isn't one. */
function noteIn(text: string): Note {
  const note: Note = JSON.parse(text)
  if (!isTime(note.since) || !isTime(note.left) || BigInt(note.last) <= 0n)
    throw new Error("not a note")
  return note
}
/** The browser may have no `localStorage` for this page, or no room in it. Everything goes on without notes then. */
function orNothing<T>(ask: () => T): T | undefined {
  try {
    return ask()
  } catch {
    return undefined
  }
}
function hearOtherPages(hear: (key: string) => void, signal: AbortSignal): void {
  const listener = ({ key, newValue }: StorageEvent): void => {
    if (key !== null && newValue !== null) hear(key)
  }
  globalThis.addEventListener("storage", listener, { signal })
}
