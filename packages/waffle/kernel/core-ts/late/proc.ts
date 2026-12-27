/**
 * `/proc`. Only its root is an inode, so that other names lead there. Everything in it is computed when somebody looks, by
 * the Worker that looks, from the tables that all share. Nothing is stored, and no other Worker is asked.
 *
 * A file has a number from `COMPUTED` on, made of the process and what it is about the process. So a handle, a working
 * directory and `st_ino` need nothing else, and a number never means another process later.
 */
import { sharedNow } from "../../../store/clock.ts"
import type { Files } from "../combined/files.ts"
import type { Kernel } from "../combined/kernel/kernel.ts"
import { Access, F, FILE_ACCESS, FileKind, isStored, LAST_PID, MAX_FDS, NONE, P, ProcState } from "../combined/kernel/layout.ts"
import type { ComputedFiles } from "../files/src/shared/computed.ts"
import { COMPUTED, InodeField as I, ModeFlag, MountField as M } from "../files/src/shared/layout.ts"
import { OUTSIDE } from "../files/src/shared/lookup.ts"
import { mountRow, volumesOf } from "../files/src/shared/mounts.ts"
import { type DirSink, Errno, FileType, OpenFlag, ROOT_INO, type Stat, Time } from "../files/src/store.ts"
import { nsAt } from "../files/src/time.ts"
import { OPEN_FILE } from "./open-file.ts"
import { text } from "./proc-text.ts"

export { OPEN_FILE }

/** What a file is about its process. Those of no process are about the machine. */
export enum Entry {
  /** The root itself, which is an inode. */
  TOP = 0,
  SELF, CPUINFO, LOADAVG, MEMINFO, MACHINE_STAT, UPTIME, SYS, SYS_KERNEL, OSRELEASE, PID_MAX,
  PROCESS, CMDLINE, COMM, CWD, EXE, FDS, ROOT, STAT, STATM, STATUS, TASKS,
  TASK, TASK_COMM, TASK_STAT, TASK_STATUS,
  /** Descriptor 0. The others follow. */
  FD = 64,
}
/** More than `Entry.FD` and all descriptors. */
export const ENTRIES = 2048
const NS_PER_MS = 1e6
/** What the store answers below this is no errno, and whoever asked it knows what to do then. */
const LOWEST_ERRNO = -4095

const ESRCH = -71
const EINVAL = -Errno.INVAL
const ENOENT = -Errno.NOENT
/** Linux still has the name that a deleted file had, and puts this after it. */
const NAMELESS = "/ (deleted)"
/** What Linux says about every link to an open file. */
const FD_LINK_SIZE = 64
const May = { READ: 4, WRITE: 2, SEARCH: 1 } as const
/** Where a listing goes on. Fixed names come first, then processes or descriptors by number. */
enum Cookie { DOT = 1, DOTS = 2, FIXED = 3, NUMBERED = 256 }

interface Shape { readonly in: Entry; readonly name: string; readonly type: number; readonly mode: number }
const file = (parent: Entry, name: string, mode = 0o444): Shape => ({ in: parent, name, type: FileType.FILE, mode })
const link = (parent: Entry, name: string): Shape => ({ in: parent, name, type: FileType.LINK, mode: 0o777 })
const directory = (parent: Entry, name: string, mode = 0o555): Shape => ({ in: parent, name, type: FileType.DIR, mode })
/** In the order in which a listing has them. A name with a number in it is empty here. */
const SHAPES: ReadonlyMap<Entry, Shape> = new Map<Entry, Shape>([
  [Entry.SELF, link(Entry.TOP, "self")],
  [Entry.CPUINFO, file(Entry.TOP, "cpuinfo")],
  [Entry.LOADAVG, file(Entry.TOP, "loadavg")],
  [Entry.MEMINFO, file(Entry.TOP, "meminfo")],
  [Entry.MACHINE_STAT, file(Entry.TOP, "stat")],
  [Entry.UPTIME, file(Entry.TOP, "uptime")],
  [Entry.SYS, directory(Entry.TOP, "sys")],
  [Entry.SYS_KERNEL, directory(Entry.SYS, "kernel")],
  [Entry.OSRELEASE, file(Entry.SYS_KERNEL, "osrelease")],
  [Entry.PID_MAX, file(Entry.SYS_KERNEL, "pid_max")],
  [Entry.PROCESS, directory(Entry.TOP, "")],
  [Entry.CMDLINE, file(Entry.PROCESS, "cmdline")],
  [Entry.COMM, file(Entry.PROCESS, "comm", 0o644)],
  [Entry.CWD, link(Entry.PROCESS, "cwd")],
  [Entry.EXE, link(Entry.PROCESS, "exe")],
  [Entry.FDS, directory(Entry.PROCESS, "fd", 0o500)],
  [Entry.ROOT, link(Entry.PROCESS, "root")],
  [Entry.STAT, file(Entry.PROCESS, "stat")],
  [Entry.STATM, file(Entry.PROCESS, "statm")],
  [Entry.STATUS, file(Entry.PROCESS, "status")],
  [Entry.TASKS, directory(Entry.PROCESS, "task")],
  [Entry.TASK, directory(Entry.TASKS, "")],
  [Entry.TASK_COMM, file(Entry.TASK, "comm", 0o644)],
  [Entry.TASK_STAT, file(Entry.TASK, "stat")],
  [Entry.TASK_STATUS, file(Entry.TASK, "status")],
])
/** Those about one thread. Their number is made of the thread's own, and the first thread has that of its process. */
const OF_THREADS: ReadonlySet<Entry> = new Set([Entry.TASK, Entry.TASK_COMM, Entry.TASK_STAT, Entry.TASK_STATUS])
/** What is left of a process that has ended, until its parent has asked. */
const OF_ZOMBIES: ReadonlySet<Entry> = new Set([Entry.PROCESS, Entry.COMM, Entry.FDS, Entry.STAT, Entry.STATM, Entry.STATUS, Entry.TASKS, Entry.TASK, Entry.TASK_COMM, Entry.TASK_STAT, Entry.TASK_STATUS])

const nodeOf = (pid: number, entry: number): number => COMPUTED + pid * ENTRIES + entry
/** Digits without a zero in front, or -1. */
const numberIn = (name: string): number => (/^(?:0|[1-9]\d{0,8})$/.test(name) ? Number(name) : -1)

export class Proc implements ComputedFiles {
  /** Notes in the tables how long a thread of this Worker has run until now, and its size. Others are up to a slice behind. */
  refresh: (slot: number) => void = () => {}
  /** What an open file is called that is no file of the store, or nothing. */
  nameOfOpen: (file: number) => string | undefined = () => undefined
  /** The row of the open file that a link was about last, as behind `OPEN_FILE`, and the process and descriptor that have it. */
  readonly opened = { file: NONE, slot: NONE, fd: NONE }
  /** The text that somebody reads in pieces. A file is computed when its first byte is read. */
  private kept = { handle: 0, node: 0, text: new Uint8Array(0) }

  constructor(readonly kernel: Kernel, private readonly files: Files) {}
  /** The one that looks. */
  get running(): number {
    return this.files.self
  }
  /** What programs could ever share: the tables, the contents of files and the pipes. */
  get memoryBytes(): number {
    return this.kernel.bytes.byteLength
  }

  // Who and what

  private pidOf(node: number): number {
    return node < COMPUTED ? 0 : Math.floor((node - COMPUTED) / ENTRIES)
  }
  private entryOf(node: number): Entry {
    return node < COMPUTED ? Entry.TOP : (node - COMPUTED) % ENTRIES
  }
  /** The row of the process or thread that a file is about, or `NONE` when it is gone. */
  private rowOf(node: number): number {
    const { kernel } = this
    const number = this.pidOf(node)
    if (!OF_THREADS.has(this.entryOf(node))) return this.find(number)
    return this.rows().find((row) => kernel.proc(row, P.Pid) === number) ?? NONE
  }
  /** The slot of a program's process, or `NONE`. The page's own agents have rows too, but they are no processes for a program. */
  private find(pid: number): number {
    const slot = this.kernel.find(pid)
    return slot === NONE || this.isPage(slot) ? NONE : slot
  }
  private isPage(slot: number): boolean {
    return this.kernel.proc(slot, P.IsPage) !== 0
  }
  /** The slot of the file's process, or `NONE` when it is gone. */
  private slotOf(node: number): number {
    const row = this.rowOf(node)
    return row === NONE ? NONE : this.kernel.proc(row, P.Home)
  }
  isZombie(slot: number): boolean {
    return (this.kernel.proc(slot, P.State) as ProcState) === ProcState.Zombie
  }
  /** The size of its memory. One that has ended has none. */
  pagesOf(slot: number): number {
    return this.isZombie(slot) ? 0 : this.kernel.proc(slot, P.Pages)
  }
  /** 0 when the process still has this, or `ENOENT`. What is about the machine is always there. */
  private present(node: number): number {
    if (this.pidOf(node) === 0) return 0
    const slot = this.slotOf(node)
    if (slot === NONE) return ENOENT
    return this.isZombie(slot) && !OF_ZOMBIES.has(this.entryOf(node)) ? ENOENT : 0
  }
  typeOf(node: number): number {
    const entry = this.entryOf(node)
    return entry >= Entry.FD ? FileType.LINK : SHAPES.get(entry)!.type
  }
  private modeOf(node: number, slot: number): number {
    const entry = this.entryOf(node)
    if (entry < Entry.FD) return SHAPES.get(entry)!.mode
    const { kernel } = this
    const row = kernel.file(slot, entry - Entry.FD)
    const access = row < 0 ? 0 : kernel.fileWord(row, F.Flags) >> FILE_ACCESS
    return 0o100 | (access & Access.Read ? 0o400 : 0) | (access & Access.Write ? 0o200 : 0)
  }
  /** Its root, and the volume that it is. */
  private top(): { readonly ino: number; readonly volume: number } {
    const { w, at } = this.files
    for (const volume of volumesOf(w)) {
      const ino = w[mountRow(volume) + M.ROOT]!
      if ((w[at.inode + ino * I.WORDS + I.MODE]! & ModeFlag.NAMES_COMPUTED) !== 0) return { ino, volume }
    }
    return { ino: ROOT_INO, volume: 0 }
  }
  /** Milliseconds since the system began. No clock that somebody sets changes that. */
  get upMs(): number {
    return Math.max(0, sharedNow() - this.kernel.began)
  }
  /** When the root was made, in milliseconds of the wall clock. */
  get booted(): number {
    return Number(nsAt(this.files.w, this.bootedAt)) / NS_PER_MS
  }
  private get bootedAt(): number {
    return this.files.at.inode + this.top().ino * I.WORDS + I.MTIME
  }

  // Names

  lookUp(parent: number, name: string): number {
    const missing = this.present(parent)
    if (missing !== 0) return missing
    const pid = this.pidOf(parent)
    const within = this.entryOf(parent)
    const number = numberIn(name)
    const node = number >= 0 ? this.numbered(pid, within, number) : this.named(pid, within, name)
    return node < 0 ? node : this.present(node) || node
  }
  private named(pid: number, within: Entry, name: string): number {
    for (const [entry, shape] of SHAPES) if (shape.in === within && shape.name === name) return nodeOf(pid, entry)
    return ENOENT
  }
  private numbered(pid: number, within: Entry, number: number): number {
    if (within === Entry.TOP) return number > 0 && number <= LAST_PID ? nodeOf(number, Entry.PROCESS) : ENOENT
    if (within === Entry.TASKS) return this.threads(pid).includes(number) ? nodeOf(number, Entry.TASK) : ENOENT
    const isOpen = within === Entry.FDS && number < MAX_FDS && this.kernel.file(this.find(pid), number) >= 0
    return isOpen ? nodeOf(pid, Entry.FD + number) : ENOENT
  }
  parentOf(node: number): number {
    const above = SHAPES.get(this.entryOf(node))!.in
    if (above === Entry.TASKS) return this.tasksOf(this.slotOf(node))
    return above === Entry.TOP ? this.top().ino : nodeOf(this.pidOf(node), above)
  }
  private tasksOf(slot: number): number {
    return slot === NONE ? ENOENT : nodeOf(this.kernel.proc(slot, P.Pid), Entry.TASKS)
  }
  /** For `getcwd`. */
  pathOf(node: number): string | number {
    const missing = this.present(node)
    if (missing !== 0) return missing
    if (node < COMPUTED) return this.files.pathOf(node)
    const above = this.pathOf(this.parentOf(node))
    return typeof above === "number" ? above : `${above}/${SHAPES.get(this.entryOf(node))!.name || this.pidOf(node)}`
  }
  list(parent: number, cookie: number, sink: DirSink): number {
    const missing = this.present(parent)
    if (missing !== 0) return missing
    for (const [at, name, node] of this.inside(parent)) if (at > cookie && !sink(name, node, node === parent ? FileType.DIR : this.typeIn(node), at)) return 0
    return 0
  }
  private typeIn(node: number): number {
    return node < COMPUTED ? FileType.DIR : this.typeOf(node)
  }
  private *inside(parent: number): Generator<readonly [cookie: number, name: string, node: number]> {
    const pid = this.pidOf(parent)
    const within = this.entryOf(parent)
    yield [Cookie.DOT, ".", parent]
    yield [Cookie.DOTS, "..", parent < COMPUTED ? this.files.paths.above(parent) : this.parentOf(parent)]
    for (const [entry, { in: above, name }] of SHAPES) if (above === within && name !== "" && this.present(nodeOf(pid, entry)) === 0) yield [Cookie.FIXED + entry, name, nodeOf(pid, entry)]
    for (const number of this.numbers(pid, within)) yield [Cookie.NUMBERED + number, String(number), this.numbered(pid, within, number)]
  }
  private numbers(pid: number, within: Entry): number[] {
    const { kernel } = this
    if (within === Entry.TASKS) return this.threads(pid)
    if (within === Entry.TOP) return this.slots().map((slot) => kernel.proc(slot, P.Pid)).sort((a, b) => a - b)
    if (within !== Entry.FDS) return []
    const slot = this.find(pid)
    return slot === NONE ? [] : Array.from({ length: kernel.fdHigh(slot) }, (_, fd) => fd).filter((fd) => kernel.file(slot, fd) >= 0)
  }
  /** The numbers of a process's threads. */
  private threads(pid: number): number[] {
    const { kernel } = this
    const slot = this.find(pid)
    return this.rows().filter((row) => slot !== NONE && kernel.proc(row, P.Home) === slot).map((row) => kernel.proc(row, P.Pid)).sort((a, b) => a - b)
  }
  /** Every process and thread of programs. */
  private rows(): number[] {
    const { kernel } = this
    return Array.from({ length: kernel.at.processes }, (_, row) => row).filter((row) => (kernel.proc(row, P.State) as ProcState) !== ProcState.Free && !this.isPage(kernel.proc(row, P.Home)))
  }
  /** Every process. */
  slots(): number[] {
    return this.rows().filter((row) => this.kernel.proc(row, P.Home) === row)
  }

  // Links

  follow(node: number): number | string {
    const entry = this.entryOf(node)
    if (entry === Entry.SELF) return this.own()
    const slot = this.slotOf(node)
    if (slot === NONE) return ENOENT
    if (!this.mayLook(slot)) return -Errno.ACCES
    if (entry === Entry.ROOT) return ROOT_INO
    if (entry === Entry.CWD) return this.cwdOf(slot)
    return entry === Entry.EXE ? this.kernel.commands.of(slot).path : this.behind(slot, entry - Entry.FD)
  }
  private own(): number {
    const { self } = this.files
    return self < 0 ? ENOENT : nodeOf(this.kernel.proc(self, P.Pid), Entry.PROCESS)
  }
  private cwdOf(slot: number): number {
    const { kernel } = this
    const row = kernel.proc(slot, P.Cwd) - 1
    const handle = row < 0 ? 0 : kernel.fileWord(row, F.Target)
    const ino = this.files.outsideFrom(row, handle) || this.files.inoOf(handle)
    // Without the lock the row can be somebody else's by now.
    return ino > 0 && kernel.proc(slot, P.Cwd) - 1 === row ? ino : ENOENT
  }
  /** Where the links of a process lead is only for its owner. */
  private mayLook(slot: number): boolean {
    const { files, kernel } = this
    return files.uid === 0 || kernel.proc(slot, P.Uid) === files.uid
  }
  /** The file itself, also when no name leads there any more. */
  private behind(slot: number, fd: number): number {
    const { kernel } = this
    const row = kernel.file(slot, fd)
    if (row < 0) return ENOENT
    Object.assign(this.opened, { file: row, slot, fd })
    if (isStored(kernel.fileWord(row, F.Kind))) {
      const ino = this.files.inoOf(kernel.fileWord(row, F.Target))
      return ino > 0 && kernel.file(slot, fd) === row ? ino : ENOENT
    }
    return this.files.outsideFrom(row, kernel.handleOf(row)) || OPEN_FILE
  }
  linkText(node: number): string | number {
    const entry = this.entryOf(node)
    if (entry === Entry.SELF) return this.files.self < 0 ? ENOENT : String(this.kernel.proc(this.files.self, P.Pid))
    const slot = this.slotOf(node)
    // As Linux has it: who may look at the links of a process that is gone cannot be told.
    if (slot === NONE || !this.mayLook(slot)) return -Errno.ACCES
    if (this.present(node) !== 0) return ENOENT
    if (entry === Entry.ROOT) return "/"
    if (entry === Entry.CWD) return this.nameOf(this.cwdOf(slot))
    if (entry === Entry.EXE) return this.exeOf(slot)
    const ino = this.behind(slot, entry - Entry.FD)
    if (ino !== OPEN_FILE) {
      const isElsewhere = ino < 0 || this.files.paths.isOutside(ino)
      const name = isElsewhere ? this.nameOf(ino) : this.files.pathOfOpen(ino, this.kernel.fileWord(this.opened.file, F.Target))
      return name === ENOENT ? NAMELESS : name
    }
    const { kernel, opened } = this
    const isTerminal = (kernel.fileWord(opened.file, F.Kind) as FileKind) === FileKind.Terminal
    return this.nameOfOpen(opened.file) ?? (isTerminal ? "/dev/tty" : `pipe:[${kernel.fileWord(opened.file, F.Target)}]`)
  }
  private nameOf(ino: number): string | number {
    if (ino < 0) return ino
    const { paths } = this.files
    // The tables only know the directory in which that file is somewhere.
    if (paths.isOutside(ino)) return this.nameOfOpen(paths.outside.from) ?? ENOENT
    return this.files.pathNow(ino)
  }
  private exeOf(slot: number): string | number {
    const { path } = this.kernel.commands.of(slot)
    // The path may have gone through links. Whoever asked has looked up its own path by now.
    const ino = this.files.find(ROOT_INO, path, true)
    if (ino >= 0) return this.nameOf(ino)
    // Whoever started a program from there has noted what it is called there.
    if (ino === OUTSIDE) return path
    return ino < LOWEST_ERRNO ? ino : `${path} (deleted)`
  }

  // Use

  maySearch(node: number): boolean {
    return this.may(node, May.SEARCH)
  }
  private may(node: number, want: number): boolean {
    const { files, kernel } = this
    if (files.uid === 0) return true
    const slot = this.slotOf(node)
    const mode = this.modeOf(node, slot)
    const isOwner = slot !== NONE && kernel.proc(slot, P.Uid) === files.uid
    return ((isOwner ? mode >> 6 : mode) & want) === want
  }
  mayOpen(node: number, flags: number): number {
    const type = this.typeOf(node)
    const isPathOnly = (flags & OpenFlag.PATH) !== 0
    if (type === FileType.LINK && !isPathOnly) return -Errno.LOOP
    if (type !== FileType.DIR && (flags & OpenFlag.DIRECTORY) !== 0) return -Errno.NOTDIR
    if (isPathOnly) return 0
    const isWritten = (flags & (OpenFlag.WRITE | OpenFlag.TRUNC)) !== 0
    if (type === FileType.DIR) return isWritten ? -Errno.ISDIR : this.allowed(node, May.READ)
    // Not even root can change what is computed.
    if (isWritten && (this.modeOf(node, NONE) & 0o200) === 0) return -Errno.ACCES
    return this.allowed(node, isWritten ? May.WRITE : May.READ)
  }
  private allowed(node: number, want: number): number {
    return this.may(node, want) ? 0 : -Errno.ACCES
  }
  stat(node: number, out: Stat): number {
    const { kernel } = this
    const entry = this.entryOf(node)
    const slot = this.slotOf(node)
    // A handle can outlive the process. Then only what does not depend on it is left.
    if (slot === NONE && entry === Entry.FDS) return ENOENT
    const isDescriptor = entry >= Entry.FD
    out.ino = out.row = node
    out.type = this.typeOf(node)
    out.mode = this.modeOf(node, slot)
    out.uid = this.ownerOf(slot, P.Uid, out.type)
    out.gid = this.ownerOf(slot, P.Gid, out.type)
    out.aux = 0
    out.nlink = out.type === FileType.DIR ? 2 : 1
    out.size = isDescriptor ? FD_LINK_SIZE : entry === Entry.FDS && !this.isZombie(slot) ? this.numbers(this.pidOf(node), entry).length : 0
    out.volume = this.top().volume
    const { times } = out
    const from = this.bootedAt
    for (let i = 0; i < Time.CONTENTS; i++) times[i] = this.files.w[from + (i & 1)]!
    times.fill(0, Time.CONTENTS)
    return 0
  }

  /** What is left of a process that is gone belongs to root when it is a directory. Else to whoever had it, and only its owner can have it open. */
  private ownerOf(slot: number, id: P.Uid | P.Gid, type: number): number {
    if (slot !== NONE) return this.kernel.proc(slot, id)
    if (type === FileType.DIR || this.files.self < 0) return 0
    return this.kernel.proc(this.files.self, id)
  }
  readLink(node: number): string | number {
    return this.typeOf(node) === FileType.LINK ? this.linkText(node) : EINVAL
  }

  /** At the handle's position, which moves. Somebody else may read there at the same time, and then each gets another part. */
  read(handle: number, into: Uint8Array): number {
    const { files } = this
    const all = this.whole(handle, files.position(handle))
    if (typeof all === "number") return all
    return copied(all, files.advance(handle, all.length, into.length, true), into)
  }
  readAt(handle: number, into: Uint8Array, from: number): number {
    const all = this.whole(handle, from)
    return typeof all === "number" ? all : copied(all, from, into)
  }
  /** All that a file says, for somebody who reads from `from` on. */
  private whole(handle: number, from: number): Uint8Array | number {
    const node = this.files.inoOf(handle)
    const { kept } = this
    const isNew = from === 0 || kept.handle !== handle || kept.node !== node
    const contents = isNew ? this.contents(node) : ""
    // Asked afterwards: while the text was made, the row may have become another process's.
    if (this.pidOf(node) !== 0 && this.slotOf(node) === NONE) return ESRCH
    if (isNew) Object.assign(kept, { handle, node, text: Uint8Array.from(contents, (char) => char.charCodeAt(0)) })
    return kept.text
  }
  private contents(node: number): string {
    const row = this.rowOf(node)
    // It was opened before the process ended.
    if (this.present(node) !== 0) return ""
    if (this.running !== NONE) this.refresh(this.running)
    return text(this, this.entryOf(node), row)
  }
  /** Only the name of a process can be written, by itself. */
  write(slot: number, handle: number, from: Uint8Array): number {
    const node = this.files.inoOf(handle)
    const target = this.slotOf(node)
    if (target === NONE) return ESRCH
    if (target !== slot) return EINVAL
    const name = String.fromCharCode(...from.subarray(0, 16)).split("\0")[0]!
    // Any thread of the process may do this, so its own Worker is not always the one.
    this.kernel.update(() => this.kernel.commands.rename(slot, name))
    return from.length
  }
}
/** Copies what comes after `from`, and answers how much that was. */
function copied(all: Uint8Array, from: number, into: Uint8Array): number {
  const bytes = all.subarray(from, from + into.length)
  into.set(bytes)
  return bytes.length
}
