/** The files of a system: each name that leads somewhere, what is there, and what the disk still has to hear of. */
import {
  Absent,
  COMPUTED,
  DentryField as D,
  DentryFlag,
  DIRECT_PAGES,
  DiskState,
  Head,
  InodeField as I,
  ModeFlag,
  MountField,
  MountState,
  NAME_LENGTH,
  NAME_REMOVED,
  OverflowField,
  PAGE,
  PAGE_WORDS,
  PageField,
  PageState,
} from "../../../../kernel/tables/store.ts"
import { FileKind, WORD_BYTES } from "../../../../kernel/tables/layout.ts"
import { FileSystem } from "../../../../kernel/abi/file-calls.ts"
import { FileType, OpenFlag, ROOT_INO } from "../../../../kernel/tables/files.ts"
import { HandleField as H, MAX_FILES } from "../../core.ts"
import { mountRow } from "../../../../kernel/tables/mounts.ts"
import type { Tables } from "../../compared-tables.ts"
import { bytesIn, digest, digestOfText, shortened } from "./bytes.ts"
import type { Said } from "./look.ts"
import { octal } from "./words.ts"

const PERMISSIONS = 0o7777
const INLINE_BYTES = (D.WORDS - D.NAME) * WORD_BYTES
const OVERFLOW_BYTES = (D.WORDS - OverflowField.NAME) * WORD_BYTES
const NO_CUT = 0x7fffffff
/** The part of `InodeField.FILE` that programs see. */
const LAST_NUMBER = 0x7fffffff
const VOLUMES = 16
/** The flags that count once a file is open. All others say how it was opened. */
const LASTING = OpenFlag.APPEND | OpenFlag.WRITE | OpenFlag.PATH
/** Up to so many bytes of a file are looked at together, and longer ones page by page. */
const AT_ONCE = 65536
const TYPES: Readonly<Record<number, string>> = {
  [FileType.FIFO]: "FIFO",
  [FileType.CHAR]: "device",
  [FileType.DIR]: "directory",
  [FileType.FILE]: "file",
  [FileType.SOCKET]: "socket",
  [FileType.LINK]: "link",
}
const MODE_FLAGS: readonly (readonly [ModeFlag, string])[] = [
  [ModeFlag.NAMES_COME, "more names may come"],
  [ModeFlag.OF_IMAGE, "as the image has it"],
]
/** What a case began with. */
export interface Before {
  /** When it was prepared, and when its call came, in milliseconds. */
  readonly prepared: number
  readonly called: number
  /** The number that the next new file would have got, on the disk and in memory. */
  readonly nextFile: number
  readonly nextInMemory: number
}
const NS_PER_MS = 1_000_000n
/** The rows of a list from the first one on. A list that comes back to one of them has no end, and nobody can tell it. */
function* listed(first: number, next: (row: number) => number): Iterable<number> {
  const seen = new Set<number>()
  for (let row = first; row > 0; row = next(row)) {
    if (seen.has(row)) throw new Error(`a list comes back to row ${row}`)
    seen.add(row)
    yield row
  }
}

export class FilesSeen {
  private readonly bytes: Uint8Array
  private readonly doubles: Float64Array
  private readonly times: BigInt64Array
  /** A path of each row, the first one of several by its letters. */
  private readonly paths = new Map<number, string>()
  private readonly said = new Map<string, Said>()
  constructor(
    private readonly tables: Tables,
    private readonly before: Before,
  ) {
    const { store } = tables
    const half = store.length >> 1
    this.bytes = new Uint8Array(store.buffer, store.byteOffset, store.byteLength)
    this.doubles = new Float64Array(store.buffer, store.byteOffset, half)
    this.times = new BigInt64Array(store.buffer, store.byteOffset, half)
    this.walk(ROOT_INO, "")
  }
  get all(): ReadonlyMap<string, Said> {
    return this.said
  }
  /** Where the file in this row is, or `undefined` when no name leads there. */
  pathOf(row: number): string | undefined {
    return this.paths.get(row)
  }
  /** The same by the number that programs see. */
  pathOfNumber(number: number, dev?: number): string | undefined {
    for (const [row, path] of this.paths) {
      const isThere = dev === undefined || FileSystem.FILES + this.inode(row, I.VOLUME) === dev
      if (isThere && this.numberOf(row) === number) return path
    }
    return undefined
  }
  private numberOf(row: number): number {
    return this.inode(row, I.FILE) & LAST_NUMBER
  }
  private inode(row: number, field: number): number {
    const { at, store } = this.tables
    return store[at.inode + row * I.WORDS + field]!
  }
  private double(row: number, field: number): number {
    return this.doubles[(this.tables.at.inode + row * I.WORDS + field) >> 1]!
  }
  private name(entry: number, field: number): number {
    const { at, store } = this.tables
    return store[at.dentry + entry * D.WORDS + field]!
  }

  private walk(directory: number, path: string): void {
    if (this.paths.has(directory)) throw new Error(`directory ${directory} has two names`)
    this.paths.set(directory, path || "/")
    this.said.set(path || "/", this.about(directory))
    for (const entry of listed(this.inode(directory, I.FIRST), (one) => this.name(one, D.NEXT))) {
      if (this.name(entry, D.LENGTH) & DentryFlag.GONE) continue
      const name = `${path}/${this.textOf(entry)}`
      const row = this.mountedAt(entry) ?? this.name(entry, D.CHILD)
      if (this.said.has(name)) throw new Error(`${name} is there twice`)
      if (this.inode(row, I.MODE) >>> 16 === FileType.DIR) this.walk(row, name)
      else {
        const known = this.paths.get(row)
        if (known === undefined || name < known) this.paths.set(row, name)
        this.said.set(name, this.about(row))
      }
      this.said.set(name, { ...this.said.get(name), place: String(this.name(entry, D.COOKIE)) })
    }
  }
  /** The directory that a name leads to instead of its own. */
  private mountedAt(entry: number): number | undefined {
    const { store } = this.tables
    for (let volume = 1; volume < VOLUMES; volume++) {
      const row = mountRow(volume)
      if (
        store[row + MountField.STATE] === MountState.MOUNTED &&
        store[row + MountField.NAME] === entry
      )
        return store[row + MountField.ROOT]!
    }
    return undefined
  }
  /** The name of an entry, by the file of which it is the name. */
  opened(word: number): string {
    if (word & NAME_REMOVED) return "a name that is gone"
    const above = this.pathOf(this.name(word, D.PARENT)) ?? "?"
    return `${above === "/" ? "" : above}/${this.textOf(word)}`
  }
  private textOf(entry: number): string {
    const length = this.name(entry, D.LENGTH) & NAME_LENGTH
    if (length <= INLINE_BYTES) return this.letters(this.placeOf(entry, D.NAME), length)
    return this.overflow(this.name(entry, D.NAME), length)
  }
  private overflow(first: number, length: number): string {
    let [text, slot] = ["", first]
    while (text.length < length) {
      if (!(slot > 0)) return `${text}… and ${length - text.length} bytes that are nowhere`
      text += this.letters(
        this.placeOf(slot, OverflowField.NAME),
        Math.min(OVERFLOW_BYTES, length - text.length),
      )
      slot = this.name(slot, OverflowField.NEXT)
    }
    return text
  }
  private placeOf(entry: number, field: number): number {
    return (this.tables.at.dentry + entry * D.WORDS + field) * WORD_BYTES
  }
  private letters(from: number, length: number): string {
    return String.fromCharCode(...this.bytes.subarray(from, from + length))
  }

  /** A file without a name too. */
  about(row: number): Said {
    const mode = this.inode(row, I.MODE)
    const type = mode >>> 16
    const said: Record<string, string> = { [TYPES[type] ?? `type ${type}`]: "" }
    said.mode = octal(mode & PERMISSIONS, 0) ?? "0"
    said.owner = `${this.inode(row, I.UID)}:${this.inode(row, I.GID)}`
    said.names = String(this.inode(row, I.NLINK))
    for (const [flag, text] of MODE_FLAGS) if (mode & flag) said[text] = ""
    if (type === FileType.DIR) this.aboutDirectory(row, said)
    else this.aboutContents(row, type, said)
    for (const [name, field] of [
      ["read", I.ATIME],
      ["written", I.MTIME],
      ["changed", I.CTIME],
    ] as const)
      said[name] = this.momentOf(this.timeOf(row, field))
    const [volume, flock] = [this.inode(row, I.VOLUME), this.inode(row, I.FLOCK)]
    if (volume !== 0) said.volume = String(volume)
    if (this.isNew(row)) said["a new number"] = ""
    if (flock !== 0 && this.inode(row, I.NLINK) > 0)
      said.flock = flock < 0 ? "by one" : `shared by ${flock}`
    return said
  }
  /** Whether it was made since the case began. Its number has to be one that no file had before. */
  private isNew(row: number): boolean {
    const { nextFile, nextInMemory } = this.before
    return this.numberOf(row) >= (this.inode(row, I.VOLUME) === 0 ? nextFile : nextInMemory)
  }
  private aboutDirectory(row: number, said: Record<string, string>): void {
    said.entries = String(this.inode(row, I.COUNT))
    said["next place"] = String(this.inode(row, I.COOKIE))
    if (this.inode(row, I.MODE) & ModeFlag.NAMES_COMPUTED) said["its names are computed"] = ""
    const absent = this.inode(row, I.ABSENT)
    if (absent === Absent.ALL) said["its names are on the disk"] = ""
    if (absent === Absent.SOME) said["names only on disk"] = String(this.inode(row, I.AWAY_COUNT))
    const above = this.inode(row, I.ABOVE)
    if (above === 0) return
    const dev = FileSystem.FILES + this.inode(row, I.VOLUME)
    said["was in"] = this.pathOfNumber(above, dev) ?? `a directory with number ${above}`
  }
  private aboutContents(row: number, type: number, said: Record<string, string>): void {
    if (type === FileType.CHAR) said.number = String(this.inode(row, I.AUX))
    else if (type === FileType.LINK)
      said.to = shortened(
        JSON.stringify(this.overflow(this.inode(row, I.DIRECT), this.double(row, I.SIZE))),
      )
    else {
      said.size = String(this.double(row, I.SIZE))
      said.holds = this.contentsOf(row)
      if (this.inode(row, I.AUX) !== 0 && type === FileType.FILE)
        said["its bytes are elsewhere"] = ""
    }
    said["contents changed"] = this.momentOf(this.timeOf(row, I.CONTENTS))
  }
  private timeOf(row: number, field: number): bigint {
    return this.times[(this.tables.at.inode + row * I.WORDS + field) >> 1]!
  }
  /** When the last change was, if no file says the same. The next one gets a later time. */
  lastChange(): string | undefined {
    const { store, at } = this.tables
    const latest = this.times[Head.LATEST >> 1]!
    let newest = 0n
    for (let row = 1; row < store[Head.INODE_HIGH]!; row++) {
      if (store[at.inode + row * I.WORDS + I.MODE] === 0) continue
      const time = this.timeOf(row, I.CTIME)
      if (time > newest) newest = time
    }
    if (latest < newest) return "before that of a file"
    const moment = this.momentOf(latest)
    return moment === this.momentOf(newest) ? undefined : moment
  }
  /** Changes of one call follow each other by a nanosecond, so a time also says which change it was. */
  momentOf(time: bigint): string {
    const [ms, more] = [time / NS_PER_MS, time % NS_PER_MS]
    const behind = more === 0n ? "" : ` + ${more} ns`
    if (ms === BigInt(this.before.called)) return `now${behind}`
    return ms === BigInt(this.before.prepared) ? `then${behind}` : String(time)
  }

  /** Of a time in milliseconds. */
  momentIn(ms: number): string {
    return this.momentOf(BigInt(Math.trunc(ms)) * NS_PER_MS)
  }

  private contentsOf(row: number): string {
    const size = this.double(row, I.SIZE)
    const pages = this.pagesOf(row)
    const onDisk = pages.filter(({ page }) => page < 0).map(({ index }) => index)
    const here = pages.filter(({ page }) => page > 0)
    const note = onDisk.length === 0 ? "" : ` and pages ${onDisk.join(" ")} on the disk`
    if (size > AT_ONCE) return this.manyPages(here, size) + note
    const all = new Uint8Array(size)
    for (const { index, page } of here)
      all.set(this.pageAt(page).subarray(0, Math.max(0, size - index * PAGE)), index * PAGE)
    return bytesIn(all) + note
  }
  private manyPages(pages: readonly Placed[], size: number): string {
    const sums = pages.map(({ index, page }) => {
      const bytes = this.pageAt(page).subarray(0, Math.max(0, size - index * PAGE))
      return `${index} ${digest(bytes)}`
    })
    return `${pages.length} pages #${digestOfText(sums.join())}`
  }
  private pageAt(page: number): Uint8Array {
    const from = (this.tables.at.page + page * PAGE_WORDS) * WORD_BYTES
    return this.bytes.subarray(from, from + PAGE)
  }
  private mapAt(page: number): Int32Array {
    if (page <= 0) return new Int32Array(0)
    const from = this.tables.at.page + page * PAGE_WORDS
    return this.tables.store.subarray(from, from + PAGE_WORDS)
  }
  private pagesOf(row: number): Placed[] {
    const found: Placed[] = []
    const add = (page: number, index: number): void => {
      if (page !== 0) found.push({ index, page })
    }
    for (let i = 0; i < DIRECT_PAGES; i++) add(this.inode(row, I.DIRECT + i), i)
    this.mapAt(this.inode(row, I.INDIRECT)).forEach((page, i) => add(page, DIRECT_PAGES + i))
    this.mapAt(this.inode(row, I.DOUBLE)).forEach((map, i) => {
      const first = DIRECT_PAGES + (i + 1) * PAGE_WORDS
      this.mapAt(map).forEach((page, k) => add(page, first + k))
    })
    return found
  }

  /** What is on the lists for the disk. */
  toSave(): Said {
    const { store } = this.tables
    const said: Record<string, string> = {}
    const add = (name: string, what: string): void => {
      said[name] = said[name] ? `${said[name]} and ${what}` : what
    }
    for (const row of listed(store[Head.DIRTY_INODES]!, (one) => this.inode(one, I.DIRTY)))
      add(this.pathOf(row) ?? "what has no name", this.itself(row))
    for (const entry of listed(store[Head.DIRTY_DENTRIES]!, (one) => this.name(one, D.DIRTY)))
      if (this.name(entry, D.LENGTH) & DentryFlag.GONE) add("names that are gone", "one")
      else add(this.opened(entry), "its name")
    for (const [name, pages] of this.dirtyPages()) add(name, `pages ${pages.join(" ")}`)
    if (store[Head.SYNC_WANT] !== store[Head.SYNC_DONE]) said["somebody waits for it"] = ""
    const dropped = this.droppedPages()
    if (dropped > 0) said["pages that no file has any more"] = String(dropped)
    return said
  }
  /** What the disk Worker does, and what it has to look for. */
  disk(): Said {
    const { store } = this.tables
    const lost = store[Head.PLACES_LOST]!
    const said: Record<string, string> = {
      "its Worker is": DiskState[store[Head.DISK_IDLE]!]?.toLowerCase() ?? "in no state",
    }
    if (lost !== 0) said["pages without a place"] = String(lost)
    return said
  }
  /** Pages behind a cut must not come back from the disk, also when the file has grown again. */
  private itself(row: number): string {
    const cut = this.inode(row, I.CUT)
    const isFile = this.inode(row, I.MODE) >>> 16 === FileType.FILE
    return isFile && cut !== NO_CUT ? `itself, cut at page ${cut},` : "itself"
  }
  private dirtyPages(): ReadonlyMap<string, readonly number[]> {
    const { store } = this.tables
    const found = new Map<string, number[]>()
    for (const row of this.pagesToSave()) {
      if (store[row + PageField.STATE]! & PageState.DROPPED) continue
      const name = this.pathOf(store[row + PageField.INODE]!) ?? "what has no name"
      const pages = (found.get(name) ?? []).concat(store[row + PageField.INDEX]!)
      found.set(
        name,
        pages.toSorted((a, b) => a - b),
      )
    }
    return found
  }
  private droppedPages(): number {
    const { store } = this.tables
    const isDropped = (row: number): boolean =>
      (store[row + PageField.STATE]! & PageState.DROPPED) !== 0
    return this.pagesToSave().filter(isDropped).length
  }
  private pagesToSave(): readonly number[] {
    const { at, store } = this.tables
    const rowOf = (page: number): number => at.pageTable + page * PageField.WORDS
    const pages = listed(store[Head.DIRTY_PAGES]!, (page) => store[rowOf(page) + PageField.NEXT]!)
    return Array.from(pages, rowOf)
  }
  volumes(): ReadonlyMap<string, Said> {
    const { store } = this.tables
    const said = new Map<string, Said>()
    for (let volume = 0; volume < VOLUMES; volume++) {
      const row = mountRow(volume)
      const [state, pages, limit] = [MountField.STATE, MountField.PAGES, MountField.LIMIT].map(
        (field) => store[row + field]!,
      )
      if (volume > 0 && state === MountState.FREE) continue
      const place = this.pathOf(store[row + MountField.ROOT]!) ?? "nowhere"
      said.set(`volume ${volume}`, {
        at: state === MountState.ENDING ? `${place}, and it ends` : place,
        pages: String(pages),
        limit: String(limit),
      })
    }
    return said
  }
  /** As what the kernel can have it open. */
  kindsOf(handle: number): readonly FileKind[] {
    const { at, store } = this.tables
    const ino = store[at.handle + handle * H.WORDS + H.INODE]!
    if (ino >= COMPUTED) return [FileKind.Computed, FileKind.Directory]
    const type = this.inode(ino, I.MODE) >>> 16
    if (type === FileType.DIR) return [FileKind.Directory]
    return type === FileType.CHAR ? [FileKind.Device] : [FileKind.Regular, FileKind.Image]
  }
  /** What the store itself allows somebody who has this open. */
  flagsOf(handle: number): number {
    const { at, store } = this.tables
    return store[at.handle + handle * H.WORDS + H.FLAGS]!
  }
  /** What a Worker has open for itself, such as the file of a program that it is about to start. It has that only by its name. */
  openFor(worker: number): readonly string[] {
    const { at, store } = this.tables
    const files: string[] = []
    for (let handle = 1; handle < store[Head.HANDLE_HIGH]!; handle++) {
      const row = at.handle + handle * H.WORDS
      if (store[row + H.INODE] === 0 || store[row + H.OWNER] !== MAX_FILES + worker + 1) continue
      const isByName = (this.flagsOf(handle) & LASTING) === OpenFlag.PATH
      files.push(`${this.fileOf(store[row + H.INODE]!)}${isByName ? "" : ", not only by its name"}`)
    }
    return files
  }
  /** An open file of the store. */
  handle(handle: number): Record<string, string> {
    const { at, store } = this.tables
    const row = at.handle + handle * H.WORDS
    const [ino, name, flock] = [H.INODE, H.DIR_AT, H.FLOCK].map((field) => store[row + field]!)
    const said: Record<string, string> = { file: this.fileOf(ino!) }
    const position = this.doubles[(row + H.POSITION) >> 1]!
    if (position !== 0) said.at = String(position)
    if (flock !== 0) said.flock = String(flock)
    const isFile = ino! < COMPUTED && this.inode(ino!, I.MODE) >>> 16 !== FileType.DIR
    if (isFile && name !== 0) said["opened as"] = this.opened(name!)
    return said
  }
  private fileOf(ino: number): string {
    if (ino >= COMPUTED) return `computed ${ino - COMPUTED}`
    return (
      this.pathOf(ino) ??
      `one without a name (${JSON.stringify(this.about(ino)).replaceAll('"', "")})`
    )
  }
}
interface Placed {
  readonly index: number
  readonly page: number
}
