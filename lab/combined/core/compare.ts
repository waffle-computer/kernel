/**
 * Do the shared tables say what the model says? This reads the words themselves and none of the calls, so that a mistake
 * in one of them cannot hide behind the same mistake in another.
 */
import { nameReader } from "../../../packages/waffle/tests/kernel/audit/names.ts"
import { handlesOf } from "../../../packages/waffle/tests/kernel/audit/handles.ts"
import { countsOf } from "../../../packages/waffle/tests/kernel/audit/counts.ts"
import { DentryField as D, HandleField as H, Head, InodeField as I, type Layout, ON_DISK, OVERFLOW_WORDS, OverflowField as O, PageField, PageState } from "../../../packages/waffle/kernel/tables/store.ts"
import { FileType, ROOT_INO, SOURCE_WORDS } from "../../../packages/waffle/kernel/tables/files.ts"
import { F, FD_CLOEXEC, FD_FILE, FILE_ACCESS, FILE_FLAGS, FILE_PATH_ONLY, isStored, MAX_FDS, P } from "../../../packages/waffle/kernel/tables/layout.ts"
import { FdFlag } from "../../../packages/waffle/kernel/abi/wire.ts"
import { type Description, type Model, type Node, NS_PER_MS, type Process } from "./model.ts"
import type { World } from "./world.ts"

const MOST = 12
const NO_FD = 0
const NO_NUMBER = -1
const bitsOf = (signals: ReadonlySet<number>): number => Array.from(signals).reduce((bits, signal) => bits | (1 << signal), 0)

export class Match {
  /** The number of each file that ever was. */
  private readonly numbers = new Map<Node, number>()
  private readonly given = new Set<number>()
  /** The nanoseconds of each time of the model. A change that nobody sees takes one too, so only the order is known before. */
  private readonly times = new Map<bigint, bigint>()
  /** Which inode each file has. */
  private rows: Map<Node, number>
  constructor(private readonly model: Model) {
    this.rows = new Map([[model.root, ROOT_INO]])
    this.numberOf(model.root, ROOT_INO)
  }
  /** The number of this file. For one that is new here it is what the kernel said, unless another file had that. */
  numberOf(node: Node, said: number): number {
    const known = this.numbers.get(node)
    if (known !== undefined) return known
    if (this.given.has(said)) return NO_NUMBER
    this.given.add(said)
    this.numbers.set(node, said)
    return said
  }
  /** What the kernel says for this time. The first time that is what it said, if at least the millisecond is right. */
  timeOf(time: bigint, said: bigint): bigint {
    const known = this.times.get(time)
    if (known !== undefined) return known
    if (time / NS_PER_MS !== said / NS_PER_MS) return time
    this.times.set(time, said)
    return said
  }

  /**
   * Takes over when the files were read, written and changed since `now`, as the tables say it. That is for what a list has made: how many
   * changes that took is not the model's concern, and `tests/kernel/core/making.ts` tries it.
   */
  takeTimes({ kernel, store: w, at }: World, now: number): void {
    const nameOf = nameReader({ w, at, memory: kernel.memory })
    const times = new BigInt64Array(w.buffer, w.byteOffset)
    const take = (time: bigint, address: number): bigint => {
      const said = times[address >> 1]!
      if (said / NS_PER_MS < BigInt(now) && time / NS_PER_MS < BigInt(now)) return time
      this.times.set(said, said)
      return said
    }
    const visit = (node: Node, ino: number): void => {
      const row = at.inode + ino * I.WORDS
      node.atime = take(node.atime, row + I.ATIME)
      node.mtime = take(node.mtime, row + I.MTIME)
      node.ctime = take(node.ctime, row + I.CTIME)
      if (node.type !== FileType.DIR) return
      for (let entry = w[row + I.FIRST]!; entry !== 0; ) {
        const name = at.dentry + entry * D.WORDS
        const child = node.names.get(nameOf(entry))
        if (child) visit(child, w[name + D.CHILD]!)
        entry = w[name + D.NEXT]!
      }
    }
    visit(this.model.root, ROOT_INO)
  }

  /** What differs. `slots` are the processes' rows in the kernel. */
  differences(world: World, processes: readonly Process[], slots: readonly number[]): string[] {
    const { files, kernel, at, store: w } = world
    const nameOf = nameReader({ w, at, memory: kernel.memory })
    const f = new Float64Array(w.buffer, w.byteOffset)
    const bad: string[] = []
    const equal = (what: string, got: unknown, want: unknown): void => void (got !== want && bad.length < MOST && bad.push(`${what}: ${String(got)} instead of ${String(want)}`))
    const found = new Map<Node, number>()
    const opens = new Map<Node, number>()
    const rows = new Map<Description, number>()
    const refs = new Map<Description, number>()

    const meet = (what: string, node: Node, ino: number): boolean => {
      equal(`${what}: row`, ino, this.rows.get(node) ?? ino)
      const said = w[at.inode + ino * I.WORDS + I.FILE]! & ~ON_DISK
      equal(`${what}: number`, said, this.numberOf(node, said))
      const isNew = !found.has(node)
      found.set(node, ino)
      return isNew
    }
    const handleOf = (what: string, file: number, node: Node): number => {
      equal(`${what}: is a file`, isStored(kernel.fileWord(file, F.Kind)), true)
      const handle = kernel.fileWord(file, F.Target)
      meet(what, node, w[at.handle + handle * H.WORDS + H.INODE]!)
      opens.set(node, (opens.get(node) ?? 0) + 1)
      return handle
    }
    const list = (path: string, node: Node): void => {
      const names: string[] = []
      const children = Array.from(node.names.values())
      for (let d = w[at.inode + found.get(node)! * I.WORDS + I.FIRST]!; d !== 0 && names.length <= children.length; d = w[at.dentry + d * D.WORDS + D.NEXT]!) {
        const child = children[names.length]
        names.push(nameOf(d))
        const ino = w[at.dentry + d * D.WORDS + D.CHILD]!
        const inside = `${path}/${names.at(-1)}`
        if (child && meet(inside, child, ino) && child.type === FileType.DIR) list(inside, child)
      }
      equal(`${path || "/"}: names`, names.join(), Array.from(node.names.keys()).join())
    }

    meet("/", this.model.root, ROOT_INO)
    list("", this.model.root)
    for (const [who, process] of processes.entries()) {
      const slot = slots[who]!
      const word = (field: number): number => kernel.proc(slot, field)
      equal(`${who}: user`, word(P.Uid), process.uid)
      equal(`${who}: group`, word(P.Gid), process.gid)
      equal(`${who}: umask`, word(P.Umask), process.umask)
      equal(`${who}: blocked`, word(P.Blocked), bitsOf(process.blocked))
      equal(`${who}: pending`, word(P.Pending) | kernel.proc(word(P.Home), P.Shared), bitsOf(process.pending))
      equal(`${who}: caught`, word(P.Caught), bitsOf(process.caught))
      equal(`${who}: ignored`, word(P.Ignored), bitsOf(process.ignored))
      equal(`${who}: ends`, word(P.Kill) !== 0, process.end !== 0)
      handleOf(`${who}: where it works`, word(P.Cwd) - 1, process.cwd)
      for (let fd = 0; fd < MAX_FDS; fd++) {
        const there = process.fds[fd]
        const entry = kernel.fdWord(slot, fd)
        equal(`${who}: ${fd} is open`, entry !== NO_FD, there !== undefined)
        if (!there || entry === NO_FD) continue
        const row = (entry & FD_FILE) - 1
        equal(`${who}: ${fd} closes on exec`, (entry & FD_CLOEXEC) !== 0, there.cloexec)
        equal(`${who}: the row of ${fd}`, row, rows.get(there.file) ?? row)
        rows.set(there.file, row)
        refs.set(there.file, (refs.get(there.file) ?? 0) + 1)
      }
    }
    for (const [file, row] of rows) {
      const flags = kernel.fileWord(row, F.Flags)
      equal(`row ${row}: descriptors`, kernel.fileWord(row, F.Refs), refs.get(file))
      equal(`row ${row}: access`, (flags & ~FILE_PATH_ONLY) >> FILE_ACCESS, file.access)
      equal(`row ${row}: only the path`, (flags & FILE_PATH_ONLY) !== 0, file.isPathOnly)
      equal(`row ${row}: appends`, (flags & FILE_FLAGS & FdFlag.APPEND) !== 0, file.appends)
      const handle = handleOf(`row ${row}`, row, file.node)
      equal(`row ${row}: position`, f[(at.handle + handle * H.WORDS + H.POSITION) >> 1], file.position)
    }
    equal("rows in use", countsOf(kernel).files, rows.size + processes.length)
    equal("handles in use", handlesOf(files).length, rows.size + processes.length)
    equal("files that share a row", found.size, new Set(found.values()).size)

    const times = new BigInt64Array(w.buffer, w.byteOffset)
    const met = new Set<bigint>()
    const timeAt = (what: string, address: number, time: bigint): void => {
      const said = times[address >> 1]!
      met.add(time)
      equal(what, said, this.timeOf(time, said))
    }
    for (const [node, ino] of found) {
      const r = at.inode + ino * I.WORDS
      const file = (field: string): string => `file ${ino}: ${field}`
      equal(file("mode"), w[r + I.MODE], (node.type << 16) | node.flag | node.mode)
      equal(file("user"), w[r + I.UID], node.uid)
      equal(file("group"), w[r + I.GID], node.gid)
      equal(file("links"), w[r + I.NLINK], node.nlink)
      equal(file("handles"), w[r + I.OPENS], opens.get(node) ?? 0)
      equal(file("size"), f[(r + I.SIZE) >> 1], node.size)
      timeAt(file("read"), r + I.ATIME, node.atime)
      timeAt(file("written"), r + I.MTIME, node.mtime)
      timeAt(file("changed"), r + I.CTIME, node.ctime)
      equal(file("volume"), w[r + I.VOLUME], 0)
      if (node.type !== FileType.DIR) equal(file("names in memory"), w[r + I.NAMED], node.nlink)
      if (node.type === FileType.CHAR) equal(file("device"), w[r + I.AUX], node.rdev)
      if (node.type === FileType.FILE) equal(file("what stands for its contents"), String(sourceAt(w, at, w[r + I.AUX]!)), String(node.source))
      if (node.type === FileType.LINK) equal(file("says"), textAt(w, at, w[r + I.DIRECT]!, node.size), node.text)
    }
    const inOrder = Array.from(met).sort((a, b) => Number(a - b)).map((time) => this.times.get(time) ?? time)
    equal("changes with a time that is not after the one before", inOrder.filter((time, i) => i > 0 && time <= inOrder[i - 1]!).length, 0)
    this.rows = found
    return bad.concat(w[Head.DURABLE] === 1 ? unnoted(w, at) : [])
  }
}
/** Nothing was ever saved here, so everything has to be on the lists of what the disk lacks. */
function unnoted(w: Int32Array, at: Layout): string[] {
  const missing = (what: string, table: number, words: number, high: number, isMissing: (row: number) => boolean): string[] =>
    Array.from({ length: w[high]! }, (_, i) => i).filter((i) => i > 0 && isMissing(table + i * words)).slice(0, MOST).map((i) => `the disk does not hear of ${what} ${i}`)
  return missing("file", at.inode, I.WORDS, Head.INODE_HIGH, (r) => w[r + I.MODE] !== 0 && w[r + I.DIRTY] === 0).concat(
    missing("name", at.dentry, D.WORDS, Head.DENTRY_HIGH, (r) => w[r + D.PARENT] !== 0 && w[r + D.DIRTY] === 0),
    missing("page", at.pageTable, PageField.WORDS, Head.PAGE_HIGH, (r) => w[r + PageField.INODE] !== 0 && w[r + PageField.INDEX]! >= 0 && (w[r + PageField.STATE]! & (PageState.DIRTY | PageState.DROPPED)) === 0),
  )
}
function sourceAt(w: Int32Array, at: Layout, slot: number): Int32Array | undefined {
  const from = at.dentry + slot * D.WORDS + O.NAME
  return slot === 0 ? undefined : w.slice(from, from + SOURCE_WORDS)
}
/** What a link says: each slot has a part of it, and the number of the next one. */
function textAt(w: Int32Array, at: Layout, first: number, length: number): string {
  let text = ""
  for (let slot = first; slot !== 0; ) {
    const row = at.dentry + slot * D.WORDS
    text += String.fromCharCode(...new Uint8Array(w.buffer, w.byteOffset + (row + O.NAME) * Int32Array.BYTES_PER_ELEMENT, OVERFLOW_WORDS * Int32Array.BYTES_PER_ELEMENT))
    slot = w[row + O.NEXT]!
  }
  return text.slice(0, length)
}
