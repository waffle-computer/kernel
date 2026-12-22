/**
 * Do the shared tables say what the model says? This reads the words themselves and none of the calls, so that a mistake
 * in one of them cannot hide behind the same mistake in another.
 */
import { DentryField as D, HandleField as H, Head, InodeField as I, type Layout, PAGE_WORDS, PageField, PageState } from "../../files/src/shared/layout.ts"
import { nanosAt, secondsAt } from "../../files/src/shared/times.ts"
import { FileType, ROOT_INO } from "../../files/src/store.ts"
import { F, FD_CLOEXEC, FD_FILE, FILE_ACCESS, FILE_FLAGS, FILE_PATH_ONLY, isStored, MAX_FDS, P } from "../kernel/layout.ts"
import { msOf } from "../../abi/time.ts"
import { FdFlag } from "../../abi/wire.ts"
import type { Description, Model, Node, Process } from "./model.ts"
import type { World } from "./world.ts"

const MOST = 12
const NO_FD = 0
const bitsOf = (signals: ReadonlySet<number>): number => Array.from(signals).reduce((bits, signal) => bits | (1 << signal), 0)

export class Match {
  /** Which inode is which file of the model. */
  private numbers: Map<Node, number>
  /** What the tables said of each file at the last look. */
  private readonly known = new Map<Node, { readonly born: number; readonly version: number; readonly changes: number }>()
  /** Every number that was a file's `BORN`. */
  private readonly births = new Set<number>()
  constructor(private readonly model: Model) {
    this.numbers = new Map([[model.root, ROOT_INO]])
  }
  /** The number of this file. For one that is new here it is what the kernel said. */
  numberOf(node: Node, said: number): number {
    if (!this.numbers.has(node)) this.numbers.set(node, said)
    return this.numbers.get(node)!
  }

  /** What differs. `slots` are the processes' rows in the kernel. */
  differences(world: World, processes: readonly Process[], slots: readonly number[]): string[] {
    const { files, kernel } = world
    const { at, w } = files
    const bad: string[] = []
    const equal = (what: string, got: unknown, want: unknown): void => void (got !== want && bad.length < MOST && bad.push(`${what}: ${String(got)} instead of ${String(want)}`))
    const found = new Map<Node, number>()
    const opens = new Map<Node, number>()
    const rows = new Map<Description, number>()
    const refs = new Map<Description, number>()

    const meet = (what: string, node: Node, ino: number): boolean => {
      equal(`${what}: number`, ino, this.numberOf(node, ino))
      const isNew = !found.has(node)
      found.set(node, ino)
      return isNew
    }
    const handleOf = (what: string, file: number, node: Node): number => {
      equal(`${what}: is a file`, isStored(kernel.fileWord(file, F.Kind)), true)
      const handle = kernel.fileWord(file, F.Object)
      meet(what, node, w[at.handle + handle * H.WORDS + H.INODE]!)
      opens.set(node, (opens.get(node) ?? 0) + 1)
      return handle
    }
    const list = (path: string, node: Node): void => {
      const names: string[] = []
      const children = Array.from(node.names.values())
      for (let d = w[at.inode + found.get(node)! * I.WORDS + I.FIRST]!; d !== 0 && names.length <= children.length; d = w[at.dentry + d * D.WORDS + D.NEXT]!) {
        const child = children[names.length]
        names.push(files.nameOf(d))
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
      equal(`${who}: pending`, word(P.Pending), bitsOf(process.pending))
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
      equal(`row ${row}: position`, files.position(handleOf(`row ${row}`, row, file.node)), file.position)
    }
    equal("rows in use", kernel.counts().files, rows.size + processes.length)
    equal("handles in use", files.handles().length, rows.size + processes.length)
    equal("files that share a number", found.size, new Set(found.values()).size)

    const f = new Float64Array(files.memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    for (const [node, ino] of found) {
      const r = at.inode + ino * I.WORDS
      const file = (field: string): string => `file ${ino}: ${field}`
      equal(file("mode"), w[r + I.MODE], (node.type << 16) | node.mode)
      equal(file("user"), w[r + I.UID], node.uid)
      equal(file("group"), w[r + I.GID], node.gid)
      equal(file("links"), w[r + I.NLINK], node.nlink)
      equal(file("handles"), w[r + I.OPENS], opens.get(node) ?? 0)
      equal(file("size"), f[(r + I.SIZE) >> 1], node.size)
      equal(file("read"), timeAt(w, r + I.ATIME), node.atime)
      equal(file("written"), timeAt(w, r + I.MTIME), node.mtime)
      equal(file("changed"), timeAt(w, r + I.CTIME), node.ctime)
      const [born, version] = [f[(r + I.BORN) >> 1]!, f[(r + I.VERSION) >> 1]!]
      const known = this.known.get(node)
      if (!known) equal(file("has another file's birth"), this.births.has(born), false)
      if (known) equal(file("birth"), born, known.born)
      if (known) equal(file("is a later version"), version > known.version, node.changes !== known.changes)
      this.births.add(born)
      this.known.set(node, { born, version, changes: node.changes })
      if (node.type === FileType.CHAR) equal(file("device"), w[r + I.AUX], node.rdev)
      if (node.type === FileType.FILE) equal(file("is a program of the image"), w[r + I.AUX] !== 0, node.isImage)
      if (node.type === FileType.LINK) equal(file("says"), textAt(files.bytes, (at.page + w[r + I.DIRECT]! * PAGE_WORDS) * Int32Array.BYTES_PER_ELEMENT, node.size), node.text)
    }
    this.numbers = found
    return bad.concat(w[Head.DURABLE] === 1 ? unnoted(w, at) : [])
  }
}
/** In milliseconds. */
const timeAt = (w: Int32Array, at: number): number => msOf({ seconds: secondsAt(w, at), nanos: nanosAt(w, at) })
/** Nothing was ever saved here, so everything has to be on the lists of what the disk lacks. */
function unnoted(w: Int32Array, at: Layout): string[] {
  const missing = (what: string, table: number, words: number, high: number, isMissing: (row: number) => boolean): string[] =>
    Array.from({ length: w[high]! }, (_, i) => i).filter((i) => i > 0 && isMissing(table + i * words)).slice(0, MOST).map((i) => `the disk does not hear of ${what} ${i}`)
  return missing("file", at.inode, I.WORDS, Head.INODE_HIGH, (r) => w[r + I.MODE] !== 0 && w[r + I.DIRTY] === 0).concat(
    missing("name", at.dentry, D.WORDS, Head.DENTRY_HIGH, (r) => w[r + D.PARENT] !== 0 && w[r + D.DIRTY] === 0),
    missing("page", at.pageTable, PageField.WORDS, Head.PAGE_HIGH, (r) => w[r + PageField.INODE] !== 0 && w[r + PageField.INDEX]! >= 0 && (w[r + PageField.STATE]! & (PageState.DIRTY | PageState.DROPPED)) === 0),
  )
}
function textAt(bytes: Uint8Array, at: number, length: number): string {
  return Array.from(bytes.subarray(at, at + length), (byte) => String.fromCharCode(byte)).join("")
}
