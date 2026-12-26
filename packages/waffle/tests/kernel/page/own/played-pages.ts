/** A site whose pages are closed too early, for tests of what the next one tells. The volume is a real one, in memory. */
import { expect } from "bun:test"
import { FakeLocks } from "../../../../../../tools/waffle-sim/origin/locks.ts"
import { EMPTIED, foundIn } from "../../../../kernel/page/disk-mount.ts"
import { LostChanges, type NoteStorage } from "../../../../kernel/page/own/lost-changes.ts"
import { letGo, setFileState, takeBack } from "../../../../store/disk/disk-hold.ts"
import { lifeLock } from "../../../../store/disk/disk-watch.ts"
import { FileState, OpenFlag, ROOT_INO, type StoreSizes } from "../../core.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { mounted } from "../../../store/mounted.ts"

const SIZES: StoreSizes = { inodes: 256, dentries: 512, handles: 16, pages: 256 }
export const NAME = "my notes"

/** The browser's, for one site. Another page hears of a note only when the test says so, or when it opens. */
export class PlayedStorage implements NoteStorage {
  readonly entries = new Map<string, string>()
  /** The calls that throw. */
  refused: readonly (keyof NoteStorage)[] = []
  calls = 0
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
    this.entries.set(key, value)
  }
  removeItem(key: string): void {
    this.allow("removeItem")
    this.entries.delete(key)
  }
}
export interface Opening {
  readonly name?: string
  readonly storage?: () => NoteStorage | null
  readonly file?: MemoryFile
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
export class Page {
  readonly told: unknown[] = []
  readonly changes: LostChanges
  readonly isAlive: Promise<void>
  private readonly tab
  private die = (): void => {}
  /** The browser's word that another page has written something. */
  hear: (key: string) => void = () => {}

  constructor(
    private readonly site: Site,
    life: string,
    readonly file: MemoryFile,
    { name = NAME, storage = () => site.storage }: Opening,
  ) {
    this.tab = mounted(file, SIZES, EMPTIED)
    this.tab.disk.loader.names(ROOT_INO)
    this.isAlive = new Promise((held) => {
      const keep = (): Promise<void> => new Promise((end) => held((this.die = end)))
      void site.locks.request(lifeLock(life), {}, keep)
    }).then(() => {})
    const { store, disk } = this.tab
    this.changes = new LostChanges({
      files: store,
      found: foundIn(disk),
      volume: encodeURIComponent(name),
      life,
      onError: (error) => void this.told.push(error),
      locks: site.locks,
      storage,
      hearNotes: (hear, over) => {
        this.hear = (key) => void (over.aborted || hear(key))
      },
    })
  }
  get w(): Int32Array {
    return this.tab.store.w
  }
  /** It leaves something in `/tmp` as well, which the next page begins without. */
  change(path: string): void {
    this.tab.store.mkdir(ROOT_INO, "/tmp", 0o777)
    this.create(`/tmp${path}`)
    this.create(path)
  }
  create(path: string): void {
    const { store } = this.tab
    const file = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    expect(file).toBeGreaterThanOrEqual(0)
    store.close(file)
  }
  remove(path: string): void {
    expect(this.tab.store.unlink(ROOT_INO, path)).toBe(0)
  }
  has(path: string): boolean {
    return this.tab.store.open(ROOT_INO, path, OpenFlag.READ, 0) >= 0
  }
  save(): void {
    expect(this.tab.store.sync()).toBe(0)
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
  /** The disk Worker lives a little longer than the page. */
  async end(): Promise<void> {
    this.changes.end()
    this.die()
    await Bun.sleep(0)
  }
  async close(): Promise<void> {
    this.changes.left()
    await this.end()
  }
  /** Another page has a note for this one. */
  hearAll(): void {
    for (const key of Array.from(this.site.storage.entries.keys())) this.hear(key)
  }
}
