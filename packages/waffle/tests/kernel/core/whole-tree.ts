/**
 * All files of a small system as lines of text, with everything that a program or the disk can learn about each. Which rows of
 * the tables they have isn't there. So this compares two ways to the same tree where the tables can't be equal word for word.
 */
import { BLOCK } from "../../../kernel/abi/calls.ts"
import {
  Head,
  InodeField as I,
  MountField,
  MountState,
} from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { mountRow, volumesOf } from "../../../kernel/core-ts/files/src/shared/mounts.ts"
import { Waiter } from "../../../kernel/core-ts/late/askings.ts"
import { type Files, FileType, newStat, OpenFlag, ROOT_INO, Time, type StoreStat } from "../core.ts"
import type { World } from "../world.ts"

/** Of the head: how much of it all volumes have together. */
const TOTALS = {
  "pages left": Head.PAGES_LEFT,
  "files in memory": Head.MEMORY_INODES,
  "names in memory": Head.MEMORY_SLOTS,
  "removed files": Head.DYING,
  "watched kinds": Head.WATCHED,
} as const
const NAMES_PER_CALL = 1000
const MOST_TRIES = 1000
/** Every time that the tests set is behind the first of these numbers, in the upper word. */
const isZero = (times: Int32Array, at: Time): boolean => times[at] === 0 && times[at + 1] === 0

class Tree {
  readonly lines: string[] = []
  private readonly found = newStat()
  /** `before` holds the times that count as old, and `bring` lets the disk answer. */
  constructor(
    private readonly files: Files,
    private readonly before: ReadonlyMap<number, string>,
    private readonly bring: (() => void) | undefined,
  ) {}
  /** What `work` answers once all of it is in memory. */
  private patient<Answer>(work: () => Answer): Answer {
    const { bring, files } = this
    if (!bring) return work()
    for (let tries = 0; tries < MOST_TRIES; tries++) {
      files.waiter = Waiter.OWN
      const answer = work()
      files.waiter = Waiter.NOBODY
      if ((answer as unknown) !== BLOCK) return answer
      bring()
    }
    throw new Error("the disk doesn't bring it")
  }

  add(path: string): void {
    const { files, found } = this
    files.actFor(0, 0)
    const errno = this.patient(() => files.stat(ROOT_INO, path || "/", false, found))
    if (errno !== 0) return void this.lines.push(`${path}: ${errno}`)
    const { type } = found
    this.lines.push(`${path || "/"}: ${this.factsOf(found)}${this.contentsOf(path, found)}`)
    // What is in `/proc` is no file of the tables.
    if (type === FileType.DIR && path !== "/proc")
      for (const name of this.namesIn(path)) this.add(`${path}/${name}`)
  }
  private factsOf(stat: StoreStat): string {
    const { w, at } = this.files
    const row = at.inode + stat.row * I.WORDS
    const mode = (w[row + I.MODE]! >>> 0).toString(8)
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
  private contentsOf(path: string, { type, aux, source, size }: StoreStat): string {
    const { files } = this
    if (type === FileType.LINK) return ` -> ${this.patient(() => files.readlink(ROOT_INO, path))}`
    if (type === FileType.CHAR) return `, device ${aux}`
    if (type !== FileType.FILE) return ""
    if (aux !== 0) return `, stands for ${source.join(" ")}`
    const bytes = new Uint8Array(size)
    const handle = this.patient(() => files.open(ROOT_INO, path, OpenFlag.READ, 0))
    this.patient(() => files.read(handle, bytes, 0))
    files.close(handle)
    return `, ${Bun.hash(bytes)}`
  }
  /** In the order in which a program gets them. */
  private namesIn(path: string): readonly string[] {
    const { files } = this
    let names: string[] = []
    const see = (name: string): boolean => names.push(name) < NAMES_PER_CALL
    const handle = this.patient(() => files.open(ROOT_INO, path || "/", OpenFlag.DIRECTORY, 0))
    this.patient(() => {
      names = []
      return files.readdir(handle, 0, see)
    })
    files.close(handle)
    return names.filter((name) => name !== "." && name !== "..")
  }
}
const keyOf = (volume: number, ino: number): number => volume * 2 ** 32 + ino

/** The times of all files, for `treeOf` later. */
export function timesIn({ files }: Pick<World, "files">): ReadonlyMap<number, string> {
  const { w, at } = files
  const all = new Map<number, string>()
  for (let row = 1; row < w[Head.INODE_HIGH]!; row++) {
    const r = at.inode + row * I.WORDS
    if (w[r + I.MODE] === 0) continue
    const isDirectory = w[r + I.MODE]! >>> 16 === FileType.DIR
    const pair = (field: number): string => `${w[r + field]}.${w[r + field + 1]}`
    const contents = isDirectory ? "0.0" : pair(I.CONTENTS)
    const number = w[r + I.FILE]! & 0x7fff_ffff
    all.set(
      keyOf(w[r + I.VOLUME]!, number),
      [pair(I.ATIME), pair(I.MTIME), pair(I.CTIME), contents].join(" "),
    )
  }
  return all
}
/** `before` is what `timesIn` has said when these times were old. Where something is on a disk, `bring` lets that answer. */
export function treeOf(
  { files }: Pick<World, "files">,
  before: ReadonlyMap<number, string>,
  bring?: () => void,
): readonly string[] {
  const { w } = files
  const totals = Object.entries(TOTALS).map(([what, field]) => `${what}: ${w[field]}`)
  const volumes = Array.from(volumesOf(w), (volume) => {
    const row = mountRow(volume)
    const { STATE, PAGES, LIMIT, MAPS, OWN_ROOM } = MountField
    const rest = [PAGES, LIMIT, MAPS, OWN_ROOM].map((field) => w[row + field])
    return `volume ${volume}: ${MountState[w[row + STATE]!]} ${rest.join(" ")}`
  })
  const tree = new Tree(files, before, bring)
  tree.add("")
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
