/**
 * All files of a small system as lines of text, with everything that a program or the disk can learn about each. Which rows of
 * the tables they have isn't there. So this compares two ways to the same tree where the tables can't be equal word for word.
 */
import { pageAt } from "../audit/map.ts"
import type { Tables } from "../audit/tables.ts"
import {
  DentryField as D,
  fileAt,
  Head,
  InodeField as I,
  ModeFlag,
  MountField,
  MountState,
  PAGE,
} from "../../../kernel/tables/store.ts"
import { mountRow, volumesOf } from "../../../kernel/tables/mounts.ts"
import {
  FileType,
  newStat,
  ROOT_INO,
  Time,
  type Stat as StoreStat,
} from "../../../kernel/tables/files.ts"
import type { PageLoader } from "../../../store/disk/disk-loads.ts"
import { TYPE_SHIFT } from "../../../store/log/records.ts"
import { WORD_BYTES } from "../../../kernel/tables/layout.ts"
import { FileRows } from "./file-rows.ts"

/** Of the head: how much of it all volumes have together. */
const TOTALS = {
  "pages left": Head.PAGES_LEFT,
  "files in memory": Head.MEMORY_INODES,
  "names in memory": Head.MEMORY_SLOTS,
  "removed files": Head.DYING,
  "watched kinds": Head.WATCHED,
} as const
/** Every time that the tests set is behind the first of these numbers, in the upper word. */
const isZero = (times: Int32Array, at: Time): boolean => times[at] === 0 && times[at + 1] === 0

class Tree {
  readonly lines: string[] = []
  private readonly found = newStat()
  private readonly rows: FileRows
  private readonly seen = new Set<number>()
  constructor(
    private readonly files: Tables,
    private readonly before: ReadonlyMap<number, string>,
    private readonly disk?: PageLoader,
  ) {
    this.rows = new FileRows(files)
  }

  add(path: string, row: number): void {
    const { rows, found } = this
    rows.fill(row, found)
    this.lines.push(`${path || "/"}: ${this.factsOf(found)}${this.contentsOf(found)}`)
    if (found.type !== FileType.DIR || path === "/proc") return
    const key = keyOf(found.volume, found.ino)
    if (this.seen.has(key)) throw new Error(`two paths to directory ${path}`)
    this.seen.add(key)
    if (rows.inode(row, I.ABSENT)) {
      const answer = this.disk?.names(row)
      if (answer !== 0) throw new Error(`cannot load names of ${path}: ${answer}`)
    }
    for (const entry of rows.entries(row)) {
      const child = rows.w[entry + D.CHILD]!
      this.add(`${path}/${rows.name(entry)}`, child)
    }
  }
  private factsOf(stat: StoreStat): string {
    const { w, at } = this.files
    const row = at.inode + stat.row * I.WORDS
    const word = w[row + I.MODE]! >>> 0
    // A file that comes from disk has this mark in any case. The audit says so when one lacks it.
    const mode = (stat.type === FileType.FILE ? word & ~ModeFlag.RESERVED : word).toString(8)
    const facts = [mode, `${stat.uid}:${stat.gid}`, stat.nlink, stat.size, `volume ${stat.volume}`]
    const opens = `opens ${w[row + I.OPENS]}`
    return facts
      .concat(opens, this.timesOf(stat), w[row + I.DIRTY] === 0 ? "saved" : "to save")
      .join(", ")
  }
  /** The moment itself depends on how many changes there were. */
  private timesOf({ times, ino, volume }: StoreStat): string {
    const old = this.before.get(keyOf(volume, ino))
    const kinds = [Time.ACCESSED, Time.MODIFIED, Time.CHANGED, Time.CONTENTS]
    const now = kinds.map((kind) => `${times[kind]}.${times[kind + 1]}`)
    const then = old?.split(" ")
    return kinds
      .map((kind, i) => {
        if (isZero(times, kind)) return "none"
        return then?.[i] === now[i] ? "old" : "new"
      })
      .join("/")
  }
  private contentsOf({ row, type, aux, source, size }: StoreStat): string {
    if (type === FileType.LINK) return ` -> ${this.rows.linkText(row)}`
    if (type === FileType.CHAR) return `, device ${aux}`
    if (type !== FileType.FILE) return ""
    if (aux !== 0) return `, stands for ${source.join(" ")}`
    const bytes = new Uint8Array(size)
    const { w, at } = this.files
    for (let offset = 0; offset < size; offset += PAGE) {
      const page = this.page(row, offset / PAGE)
      if (page === 0) continue
      const start = w.byteOffset + at.page * WORD_BYTES + page * PAGE
      bytes.set(new Uint8Array(w.buffer, start, Math.min(PAGE, size - offset)), offset)
    }
    return `, ${Bun.hash(bytes)}`
  }
  /** The disk may need to fetch a map before the page. Read the pointer again afterwards. */
  private page(row: number, index: number): number {
    const inode = this.files.at.inode + row * I.WORDS
    const current = (): number | undefined => pageAt(this.files, inode, index)
    const page = current()
    if (page !== undefined && page >= 0) return page
    const answer = this.disk?.load(row, index, 1)
    const loaded = current()
    if (answer !== 0 || loaded === undefined || !Number.isInteger(loaded) || loaded < 0)
      throw new Error(`cannot load page ${index} of ${row}: ${answer}`)
    return loaded
  }
}
const keyOf = (volume: number, ino: number): number => volume * 2 ** 32 + ino

/** The times of all files, for `treeOf` later. */
export function timesIn({ files }: { readonly files: Tables }): ReadonlyMap<number, string> {
  const { w, at } = files
  const all = new Map<number, string>()
  for (let row = 1; row < w[Head.INODE_HIGH]!; row++) {
    const r = at.inode + row * I.WORDS
    if (w[r + I.MODE] === 0) continue
    const isDirectory = w[r + I.MODE]! >>> TYPE_SHIFT === FileType.DIR
    const pair = (field: number): string => `${w[r + field]}.${w[r + field + 1]}`
    const contents = isDirectory ? "0.0" : pair(I.CONTENTS)
    all.set(
      keyOf(w[r + I.VOLUME]!, fileAt(w, at, row)),
      [pair(I.ATIME), pair(I.MTIME), pair(I.CTIME), contents].join(" "),
    )
  }
  return all
}
/** `before` is what `timesIn` has said when these times were old. Where something is on a disk, the disk loader brings missing names and pages. */
export function treeOf(
  { files }: { readonly files: Tables },
  before: ReadonlyMap<number, string>,
  disk?: PageLoader,
): readonly string[] {
  const { w } = files
  const totals = Object.entries(TOTALS).map(([what, field]) => `${what}: ${w[field]}`)
  const volumes = Array.from(volumesOf(w), (volume) => {
    const row = mountRow(volume)
    const { STATE, PAGES, LIMIT, MAPS, OWN_ROOM } = MountField
    const rest = [PAGES, LIMIT, MAPS, OWN_ROOM].map((field) => w[row + field])
    return `volume ${volume}: ${MountState[w[row + STATE]!]} ${rest.join(" ")}`
  })
  const tree = new Tree(files, before, disk)
  tree.add("", ROOT_INO)
  return totals.concat(volumes, tree.lines)
}
/** Lines that only one of them has. */
export function unlike(want: readonly string[], got: readonly string[]): readonly string[] {
  const [wanted, given] = [new Set(want), new Set(got)]
  return want
    .filter((line) => !given.has(line))
    .map((line) => `not there: ${line}`)
    .concat(got.filter((line) => !wanted.has(line)).map((line) => `instead: ${line}`))
}
