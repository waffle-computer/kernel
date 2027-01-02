/**
 * A site whose pages are closed too early, for tests of what the next one tells. The volume is a real one, in memory. A test file
 * chooses its core first, as for `mounted`.
 */
import { expect, setSystemTime } from "bun:test"
import { FILE_LAG_MS } from "../../../../store/clock.ts"
import { FakeLocks } from "../../../../../../tools/waffle-sim/origin/locks.ts"
import { EMPTIED, foundIn } from "../../../../kernel/page/disk-mount.ts"
import {
  LostChanges,
  type LostChangesOptions,
  type NoteStorage,
} from "../../../../kernel/page/own/lost-changes.ts"
import { letGo, setFileState, takeBack } from "../../../../store/disk/disk-hold.ts"
import { lifeLock } from "../../../../store/disk/disk-watch.ts"
import { Flag } from "../../../../store/disk/head-values.ts"
import { isAllKept } from "../../../../store/disk/unsaved.ts"
import { Making } from "../../../../kernel/core/making.ts"
import { STORE_OWNER } from "../../../../kernel/page/disk-sleep.ts"
import { FileState, Head, PAGE } from "../../../../kernel/tables/store.ts"
import { isDirty } from "../../../../kernel/tables/disk.ts"
import { loseDisk } from "../../core.ts"
import { newStat, OpenFlag, ROOT_INO } from "../../../../kernel/tables/files.ts"
import { type DayProgram, liveDayOf, type LoopFile } from "../../../store/disk-day.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { mounted, type Sizes } from "../../../store/mounted.ts"
import { put } from "../../../store/one-value.ts"

const SIZES: Sizes = { inodes: 256, pages: 256 }
/** A loss begins at the file time of the last save and ends at the wall time when the page left. */
export const setFileTime = (ms: number): void => void setSystemTime(ms + FILE_LAG_MS)

export const NAME = "my notes"

/** The browser's, for one site. Another page hears of a note only when the test says so, or when it opens. */
export class PlayedStorage implements NoteStorage {
  readonly entries = new Map<string, string>()
  /** The calls that throw. */
  refused: readonly (keyof NoteStorage)[] = []
  calls = 0
  /** Is called before something is written. Another page can be quicker, and whoever writes doesn't see that any more. */
  beforeWriting: (key: string) => void = () => {}
  /** Is called after each change. The browser can end a page there, and this is what it leaves. */
  onChange: () => void = () => {}
  private allow(call: keyof NoteStorage): void {
    this.calls++
    if (this.refused.includes(call)) throw new DOMException("no", "QuotaExceededError")
  }
  get length(): number {
    this.allow("length")
    return this.entries.size
  }
  key(index: number): string | null {
    this.allow("key")
    return Array.from(this.entries.keys())[index] ?? null
  }
  getItem(key: string): string | null {
    this.allow("getItem")
    return this.entries.get(key) ?? null
  }
  setItem(key: string, value: string): void {
    this.allow("setItem")
    this.beforeWriting(key)
    this.entries.set(key, value)
    this.onChange()
  }
  removeItem(key: string): void {
    this.allow("removeItem")
    this.entries.delete(key)
    this.onChange()
  }
}
export interface Opening {
  readonly name?: string
  readonly storage?: () => NoteStorage | null
  readonly file?: MemoryFile
  /** What happens while the page writes a note, after it has looked what is unsaved. */
  readonly whileNoting?: (page: Page) => void
}
export class Site {
  readonly storage = new PlayedStorage()
  readonly locks = new FakeLocks()
  private readonly file = new MemoryFile()
  private pages = 0

  /** A page with the site's workspace. Its start is over, and it has looked for notes. It has changed something, and all of that is saved. */
  async open(opening: Opening = {}): Promise<Page> {
    const page = await this.begin(opening)
    page.change(`/start${this.pages}`)
    page.save()
    page.changes.started()
    page.changes.look()
    return page
  }
  async begin(opening: Opening = {}): Promise<Page> {
    const page = new Page(this, `page-${this.pages++}`, opening.file ?? this.file, opening)
    await page.isAlive
    return page
  }
}
/** Whether somebody who opens the volume now finds that file. */
export const isInVolume = (file: MemoryFile, path: string): boolean =>
  mounted(new MemoryFile(file), SIZES, EMPTIED).store.open(path, OpenFlag.READ, 0) >= 0

export class Page {
  readonly told: unknown[] = []
  readonly changes: LostChanges
  readonly isAlive: Promise<void>
  private readonly tab
  private die = (): void => {}
  private readonly loss = new AbortController()
  /** The browser's word that another page has written something. */
  hear: (key: string) => void = () => {}

  constructor(
    private readonly site: Site,
    life: string,
    readonly file: MemoryFile,
    { name = NAME, storage = () => site.storage, whileNoting }: Opening,
  ) {
    this.tab = mounted(file, SIZES, EMPTIED)
    this.tab.disk.loader.names(ROOT_INO)
    this.isAlive = new Promise((held) => {
      const keep = (): Promise<void> => new Promise((end) => held((this.die = end)))
      void site.locks.request(lifeLock(life), {}, keep)
    }).then(() => {})
    const { store, disk } = this.tab
    const found = foundIn(disk)
    const noting = (): string => {
      whileNoting?.(this)
      return found.id
    }
    this.changes = new LostChanges({
      files: store,
      found: {
        ...found,
        get id() {
          return noting()
        },
      },
      volume: encodeURIComponent(name),
      life,
      told: this.loss.signal,
      onError: (error) => void this.told.push(error),
      locks: site.locks,
      storage,
      hearNotes: (hear, over) => {
        this.hear = (key) => void (over.aborted || hear(key))
      },
    })
  }
  get files(): LostChangesOptions["files"] {
    return this.tab.store
  }
  get w(): Int32Array {
    return this.tab.store.w
  }
  /** It leaves something in `/tmp` as well, which the next page begins without. */
  change(path: string): void {
    this.tab.store.mkdir("/tmp", 0o777)
    this.create(`/tmp${path}`)
    this.create(path)
  }
  create(path: string): void {
    const { store } = this.tab
    const file = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    expect(file).toBeGreaterThanOrEqual(0)
    store.close(file)
  }
  /** A file with contents. */
  fill(path: string): void {
    expect(put(this.tab.store, path, 1)).toBe(PAGE)
  }
  /** Where those are on the disk. */
  blockOf(path: string): number {
    const { store, disk } = this.tab
    const stat = newStat()
    expect(store.stat(path, true, stat)).toBe(0)
    return disk.index.blockOf(stat.ino, 0)
  }
  /** A volume that nobody saves. */
  mountMemory(path: string): void {
    const { store } = this.tab
    expect(store.mkdir(path, 0o755)).toBe(0)
    expect(store.make({ kind: Making.MOUNT, path, mode: 0o755, pages: 32 })).toBe(0)
  }
  /** Writes into a file whose name is gone. The program that has it open may close it then. */
  writeNameless(path: string, isClosed: boolean): void {
    const { store } = this.tab
    const file = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    expect(store.unlink(path)).toBe(0)
    expect(store.write(file, new Uint8Array(1), 0)).toBe(1)
    if (isClosed) store.close(file)
  }
  remove(path: string): void {
    expect(this.tab.store.unlink(path)).toBe(0)
  }
  has(path: string): boolean {
    return this.tab.store.open(path, OpenFlag.READ, 0) >= 0
  }
  save(): void {
    expect(this.tab.store.sync()).toBe(0)
  }
  /** False when the disk fails in it. */
  trySave(): boolean {
    return this.tab.store.sync() === 0
  }
  /** Its disk Worker writes what has changed. No commit names that yet, unless it is the first that this page writes. */
  writeAhead(): void {
    this.tab.disk.putDown()
  }
  /** Something has changed that is in no commit. */
  get hasUncommitted(): boolean {
    return isDirty(this.w) || this.tab.disk.isGathering
  }
  /** Its disk Worker works on `file` until the program is over. It ends before that when this mount can't go on. */
  work(file: LoopFile, program: DayProgram): Promise<void> {
    return liveDayOf(this.tab, file, program)
  }
  /** Others can have the volume now. */
  giveAway(state = FileState.CLOSED): void {
    letGo(this.w)
    setFileState(this.w, state)
  }
  takeBack(): void {
    takeBack(this.w)
    setFileState(this.w, FileState.OPEN)
  }
  /** Its disk Worker is about to end, as `runDisk` does it. It says why, unless it is an error that it did not expect. */
  beginDiskEnd(why: FileState): void {
    const { w } = this.files
    if (!isAllKept(this.files)) Atomics.store(w, Head.COMMITTING, Flag.UP)
    if (why !== FileState.OPEN) setFileState(w, why)
  }
  endDisk(why: FileState = FileState.OPEN): void {
    this.beginDiskEnd(why)
    loseDisk(this.w, this.files.at, STORE_OWNER)
  }
  /** Its app hears that the volume is lost. */
  tellApp(): void {
    this.loss.abort()
  }
  /** What its disk Worker asks once the file is open again. */
  isStillMine(): boolean {
    return this.tab.disk.isStillMine()
  }
  /** The disk Worker lives a little longer than the page. */
  async end(): Promise<void> {
    this.changes.end()
    this.die()
    await Bun.sleep(0)
  }
  async close(): Promise<void> {
    this.changes.leaveNote()
    await this.end()
  }
  /** Another page has a note for this one. */
  hearAll(): void {
    for (const key of Array.from(this.site.storage.entries.keys())) this.hear(key)
  }
}
