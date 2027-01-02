/**
 * Tells of changes that a page has lost because it was closed, loaded again or ended while it was hidden, before the disk had them. That
 * page can't tell it any more, so it leaves a note in `localStorage`, and the next page with the same volume tells it.
 *
 * The volume decides, not the note. The note only names the last change that the page had. Whoever reads it looks whether the volume had
 * that one when it was opened. So a page can note its changes while they are still being saved, and a disk Worker that finishes after its
 * page makes nobody tell a loss that there isn't. Only for the bytes of mapped files the note decides, see `Note.isInBuffers`.
 *
 * A note stays as it was written. Its writer or its reader takes it away, and no key is used twice. So two pages can't undo what the
 * other one has written, although nothing keeps them from writing at the same time.
 *
 * A page writes its next note before it takes the last one away, and the browser can end it in between. So whoever finds two notes of
 * one page takes them for one: the later counts, and the page that is gone is told of once.
 */
import { fileState, isClosed, isDiskGone } from "../../../store/disk/disk-hold.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import {
  hasUnsaved,
  hasUnsavedInBuffers,
  lastChange,
  type StoreWords,
} from "../../../store/disk/unsaved.ts"
import { insist } from "../../../store/disk/web-locks.ts"
import { msOf, settledNsAt } from "../../../store/time.ts"
import { FileState, Head } from "../../tables/store.ts"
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
   * The page had given its file away before it saved this, or its disk had ended, so the volume can't have it. Somebody else may have
   * written to the volume meanwhile. It doesn't count when a commit has it whose flush has failed: then the volume may have it.
   */
  readonly isGivenUp: boolean
  /**
   * One save may have come through all the same: the browser was just opening the file for the page again when it wrote this, or the disk
   * had ended in a save. This is the time that the volume has then, as `last`. See `LastChange.onceSaved`.
   */
  readonly ifSaved?: string | undefined
  /**
   * Bytes of a mapped file were in none of its pages. A save in between has taken the file's time to the disk without them, so no time
   * of the volume says that it has them. Only the page itself sees it, and takes the note away then.
   */
  readonly isInBuffers?: true | undefined
  /** All that was changed until then is on the disk, in ms since 1970. What came later may be. */
  readonly since: number
  /** When the page was left or hidden, by the computer's clock. */
  readonly left: number
}

interface Noted {
  readonly key: string
  readonly note: Note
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
  /** Aborted when the app hears that this page has lost its volume. */
  readonly told: AbortSignal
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
  /** Pages that are gone and that this one has told of. A note of theirs that arrives only now is of the same loss. */
  private readonly toldOf = new Set<string>()

  constructor(private readonly options: LostChangesOptions) {
    const { storage = () => globalThis.localStorage, told } = options
    // This reads nothing yet.
    this.storage = orNothing(storage) ?? undefined
    // What isn't saved is lost with the volume, and nobody has to hear that twice.
    told.addEventListener("abort", () => this.back(), { once: true })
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
    // Somebody may have looked for the note before already, and the volume has later changes since then.
    const missing = this.ownKey === undefined ? undefined : this.toldSince(this.ownKey)
    // That one goes only after this one is there. It is still right when there is no room for this one.
    if (!this.write(key, note)) return
    // A later save may hide the loss without its mark. Keep the old pair until the new pair fits.
    if (missing !== undefined && !this.mark(key, missing)) return this.remove(key)
    this.back()
    this.ownKey = key
  }
  private unsaved(): Note | undefined {
    const { files, found } = this.options
    const { w } = files
    // Asked first. The last save can end while the rest is looked at, and the file is given away then with all of it.
    const mayGetIt = fileState(w) !== FileState.CLOSED
    const isWithoutFile = isClosed(w) || hasEnded(w)
    if (this.startedAt === undefined || this.hasNobodyToTell(w)) return undefined
    // Most pages have saved everything. Only for the others it is worth to look where each file is.
    if (!hasUnsaved(files)) return undefined
    const { startedAt } = this
    // First, as in `hasUnsaved`.
    const isInBuffers = hasUnsavedInBuffers(files, EMPTIED)
    const { time, saved, onceSaved, mayBeThere } = lastChange(files, EMPTIED)
    if (!isInBuffers && (time <= saved || time <= startedAt)) return undefined
    // Nobody knows how long a buffer has had them.
    const isEarlier = isInBuffers && startedAt < saved
    return {
      volume: found.id,
      isOnDisk: !found.isNew || Atomics.load(w, Head.COMMITS) > 0,
      last: String(time),
      isGivenUp: isWithoutFile && !mayBeThere,
      ifSaved: isWithoutFile && mayGetIt ? String(onceSaved) : undefined,
      isInBuffers: isInBuffers || undefined,
      since: msOf(isEarlier ? startedAt : saved),
      left: Date.now(),
    }
  }
  /** A page can leave during dispose() before the app hears that the disk ended. */
  private hasNobodyToTell(w: Int32Array): boolean {
    if (fileState(w) === FileState.CLEARED) return true
    return hasEnded(w) && this.options.told.aborted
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
    hearNotes((key) => void (hasFile() && this.judge(this.writerOf(key))), this.over.signal)
    this.judgeAll()
  }

  private keys(): string[] {
    const { storage } = this
    if (!storage) return []
    return orNothing(() => Array.from(storage, (_, i) => storage.key(i) ?? "")) ?? []
  }
  /** The page that has noted this about the volume. Undefined when it is this one, or the key is another one. */
  private writerOf(key: string): string | undefined {
    const { volume, life } = this.options
    const [writer, , noted] = key.slice(Prefix.NOTE.length).split(":")
    if (!key.startsWith(Prefix.NOTE) || noted !== volume || !writer) return undefined
    return writer === life ? undefined : writer
  }
  /** What that page has noted, the latest last. A note that nobody can read goes away. */
  private notesOf(writer: string): Noted[] {
    const notes: Noted[] = []
    for (const key of this.keys()) {
      if (this.writerOf(key) !== writer) continue
      const note = this.read(key)
      if (note) notes.push({ key, note })
      else this.remove(key)
    }
    notes.sort((one, other) => numberOf(one.key) - numberOf(other.key))
    return notes
  }
  private judgeAll(): void {
    const writers = new Set(this.keys().map((key) => this.writerOf(key)))
    for (const writer of writers) this.judge(writer)
  }
  private judge(writer: string | undefined): void {
    if (writer === undefined) return
    const notes = this.notesOf(writer)
    const latest = notes.at(-1)
    if (!latest) return
    const since = this.toldOf.has(writer) ? undefined : this.missingSince(notes, latest.note)
    if (since === undefined) return this.removeAll(notes)
    // This page may end before it can tell it, and the volume has later changes then.
    this.mark(latest.key, since)
    void this.tell(writer, latest.key, since)
  }
  /** Changes after this time are missing. Undefined when none are. */
  private missingSince(notes: readonly Noted[], note: Note): number | undefined {
    // What was missing when somebody looked still is, also when its page has written one more note since.
    const told = notes.map(({ key }) => this.toldSince(key)).find(isTime)
    if (told !== undefined) return told
    const { found } = this.options
    const isSame = note.volume === found.id
    // The site was cleared, or the volume erased. One that was never saved has left no volume, and the next page made a new one.
    const isReplaced = !note.isOnDisk && (found.isNew || note.isGivenUp)
    if (!isSame && !isReplaced) return undefined
    const latest = isSame ? found.latest : 0n
    if (note.isInBuffers) return Math.min(msOf(latest), note.since)
    if (latest < BigInt(note.last)) return msOf(latest)
    // Two pages that have changed the volume apart from each other can have the same times, once the clock was set back. So for a
    // page without its file no time says that the volume has the change. For one with its file it does, flushed or not.
    if (!note.isGivenUp || note.ifSaved === String(latest)) return undefined
    return note.since
  }
  private mark(key: string, since: number): boolean {
    return this.write(missingKey(key), since)
  }
  private toldSince(key: string): number | undefined {
    const told = orNothing(() => this.storage?.getItem(missingKey(key)))
    return told ? Number(told) : undefined
  }
  /**
   * Waits until the writer is gone for good. Until then somebody can come back to it, and it still has everything. It takes away what
   * was judged then, and a note that it writes later is judged anew.
   */
  private async tell(writer: string, judged: string, since: number): Promise<void> {
    const { signal } = this.over
    const tellOnce = (): void => {
      if (signal.aborted) return
      const notes = this.notesOf(writer)
      const latest = notes.at(-1)
      // Its page can have taken it away just before its mark was there.
      if (!latest || !notes.some(({ key }) => key === judged)) return this.remove(judged)
      this.removeAll(notes)
      this.toldOf.add(writer)
      const { left } = latest.note
      // Later only when the clock was set back. The volume's times never go back.
      const from = Math.min(since, left)
      this.options.onError(new ChangesLost(decodeURIComponent(this.options.volume), from, left))
    }
    const { locks = navigator.locks } = this.options
    const asking = insist(() => locks.request(lifeLock(writer), { signal }, tellOnce), signal)
    // It ends with this runtime, or this page may have no locks. The note is still there for the next page.
    await asking.catch(() => {})
  }

  /** False when the browser has no room for it. */
  private write(key: string, value: Note | number): boolean {
    const { storage } = this
    if (!storage) return false
    return orNothing(() => (storage.setItem(key, JSON.stringify(value)), true)) ?? false
  }
  private read(key: string): Note | undefined {
    return orNothing(() => noteIn(this.storage?.getItem(key) ?? ""))
  }
  private removeAll(notes: readonly Noted[]): void {
    for (const { key } of notes) this.remove(key)
  }
  private remove(key: string): void {
    for (const each of [key, missingKey(key)]) orNothing(() => this.storage?.removeItem(each))
  }
}

const missingKey = (key: string): string => Prefix.MISSING + key.slice(Prefix.NOTE.length)
/** How many notes its page had written before this one. */
const numberOf = (key: string): number => Number(key.split(":")[2])
/** Nothing is saved any more. The disk Worker says why before it says that it is gone. */
const hasEnded = (w: Int32Array): boolean => isDiskGone(w) || ENDED.has(fileState(w))
const ENDED: ReadonlySet<FileState> = new Set([FileState.CHANGED, FileState.BROKEN])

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
