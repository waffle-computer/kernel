/** What there is to see of a system on real Linux, with the names that `../look/` has for the same. */
import { setImmediate } from "node:timers/promises"
import { bytesIn, digest, shortened } from "../look/bytes.ts"
import type { Look, Said } from "../look/look.ts"
import { ending, octal, signalName, signalsIn } from "../look/words.ts"
import { LIBC_CANCEL } from "../../../../kernel/abi/process.ts"
import { MAX_SIGNAL, Signal } from "../../../../kernel/tables/layout.ts"
import { PAGE } from "../../../../kernel/tables/store.ts"
import type { Task } from "../../../../kernel/worker/task/task.ts"
import { endOf } from "./calls.ts"
import { namesIn, timeIn } from "./results.ts"
import { At, O, Seek, Stat, Sys } from "./numbers.ts"
import { MOST, type Observer } from "./observer.ts"
import { type Caller, OBSERVER, REPLY_LIMIT_MS, type Sandbox, State } from "./sandbox.ts"
import { callerOf, type LinuxSystem } from "./system.ts"

const Type = {
  FIFO: 0o01,
  DEVICE: 0o02,
  DIRECTORY: 0o04,
  FILE: 0o10,
  LINK: 0o12,
  SOCKET: 0o14,
} as const
const TYPES: Readonly<Record<number, string>> = {
  [Type.FIFO]: "FIFO",
  [Type.DEVICE]: "device",
  [Type.DIRECTORY]: "directory",
  [Type.FILE]: "file",
  [Type.LINK]: "link",
  [Type.SOCKET]: "socket",
}
const PERMISSIONS = 0o7777
/** Up to so many bytes of a file are looked at together, as in `../look/files.ts`. */
const AT_ONCE = 65536
/** Where somebody is who has read all of a directory. */
const END_OF_DIRECTORY = "2147483647"
/** A letter for each byte, as `../look/` has names. */
const lettersOf = (bytes: Uint8Array): string => String.fromCharCode(...bytes)

export class LinuxFiles {
  readonly all = new Map<string, Said>()
  private readonly paths = new Map<string, string>()
  /** Of the root. */
  private dev: number | undefined
  constructor(
    private readonly observer: Observer,
    private readonly moments: LinuxSystem["moments"],
  ) {
    this.walk("/")
  }
  /** The first path of the file with this number. */
  pathOfNumber(number: number, dev?: number): string | undefined {
    return this.paths.get([dev ?? this.dev, number].join())
  }
  momentOf(time: bigint): string {
    if (time >= this.moments.now && this.moments.now > 0n) return "now"
    return time >= this.moments.before ? "then" : String(time)
  }
  private walk(path: string): void {
    const stat = this.stat(path)
    const [dev, ino] = [Stat.DEV, Stat.INO].map((at) => Number(stat.getBigUint64(at, true)))
    const number = [dev, ino].join()
    this.dev ??= dev!
    const known = this.paths.get(number)
    if (known === undefined || path < known) this.paths.set(number, path)
    const type = stat.getUint32(Stat.MODE, true) >>> 12
    const names = type === Type.DIRECTORY ? this.namesOf(path) : []
    this.all.set(path, this.about(path, stat, type, names.length))
    for (const name of names) this.walk(`${path === "/" ? "" : path}/${name}`)
  }
  private stat(path: string): DataView {
    this.observer.sys(Sys.FSTATAT, [path], At.CWD, null, this.observer.out, At.NOFOLLOW)
    return new DataView(this.observer.told(Stat.BYTES).buffer)
  }
  private namesOf(path: string): string[] {
    const { observer } = this
    const fd = observer.sys(Sys.OPENAT, [path], At.CWD, null, O.DIRECTORY)
    const names: string[] = []
    for (;;) {
      const count = observer.sys(Sys.GETDENTS, [], fd, observer.out, MOST)
      if (count === 0) break
      for (const { name } of namesIn(observer.told(count))) names.push(lettersOf(name))
    }
    observer.sys(Sys.CLOSE, [], fd)
    return names.filter((name) => name !== "." && name !== "..")
  }
  private about(path: string, stat: DataView, type: number, entries: number): Said {
    const word = (at: number): number => stat.getUint32(at, true)
    const said: Record<string, string> = {
      [TYPES[type] ?? `type ${type}`]: "",
      mode: `0${(word(Stat.MODE) & PERMISSIONS).toString(8)}`,
      owner: `${word(Stat.UID)}:${word(Stat.GID)}`,
      names: String(stat.getBigUint64(Stat.NLINK, true)),
    }
    if ((word(Stat.MODE) & PERMISSIONS) === 0) said.mode = "0"
    if (type === Type.DIRECTORY) said.entries = String(entries)
    if (type === Type.LINK) said.to = shortened(JSON.stringify(this.targetOf(path)))
    if (type === Type.FILE) {
      const size = Number(stat.getBigUint64(Stat.SIZE, true))
      said.size = String(size)
      said.holds = this.contentsOf(path, size)
    }
    said.read = this.momentOf(timeIn(stat, Stat.ATIME))
    said.written = this.momentOf(timeIn(stat, Stat.MTIME))
    said.changed = this.momentOf(timeIn(stat, Stat.CTIME))
    return said
  }
  private targetOf(path: string): string {
    const { observer } = this
    const count = observer.sys(Sys.READLINKAT, [path], At.CWD, null, observer.out, MOST)
    return lettersOf(observer.told(count))
  }
  private contentsOf(path: string, size: number): string {
    const { observer } = this
    if (size === 0) return bytesIn(new Uint8Array(0))
    const fd = observer.sys(Sys.OPENAT, [path], At.CWD, null, 0)
    const text = size > AT_ONCE ? this.manyPages(fd, size) : bytesIn(this.bytesAt(fd, 0, size))
    observer.sys(Sys.CLOSE, [], fd)
    return text
  }
  private bytesAt(fd: number, place: number, length: number): Uint8Array {
    return this.observer.told(
      this.observer.sys(Sys.PREAD, [], fd, this.observer.out, length, place),
    )
  }
  private manyPages(fd: number, size: number): string {
    const sums: string[] = []
    for (let at = 0; ; at += PAGE) {
      at = this.observer.tried(Sys.LSEEK, [], fd, at, Seek.DATA)
      if (at < 0 || at >= size) break
      sums.push(`${at / PAGE} ${digest(this.bytesAt(fd, at, PAGE))}`)
    }
    return `${sums.length} pages #${digest(new TextEncoder().encode(sums.join()))}`
  }
}

/** What `/proc` says about a process, by the names of its lines. */
interface Status {
  readonly [name: string]: string
}
const KILL = 1n << BigInt(Signal.KILL - 1)

/** A caller between requests sleeps in its FIFO unless stopped or in a waiting call.
 * Linux complete_signal marks each thread with KILL for a fatal group exit. It can
 * clear that bit before the parent can learn the actual signal with waitid. */
export async function settledStatus(sandbox: Pick<Sandbox, "proc">, pid: number) {
  const deadline = performance.now() + REPLY_LIMIT_MS
  let exiting = false
  for (;;) {
    const status = linesOf(sandbox.proc(pid, "status"))
    const state = status.State![0]
    if (state === State.ZOMBIE || state === State.DEAD) return { status, isOver: true }
    const pending = BigInt(`0x${status.SigPnd}`) | BigInt(`0x${status.ShdPnd}`)
    if ((pending & KILL) !== 0n) exiting = true
    const asleep = state === State.ASLEEP && (pending & ~BigInt(`0x${status.SigBlk}`)) === 0n
    if (!exiting && (asleep || state === State.STOPPED)) return { status, isOver: false }
    if (performance.now() >= deadline)
      throw new Error(`Linux process ${pid} did not settle: ${status.State}`)
    await setImmediate()
  }
}

const SIGNAL_LINES = [
  ["pending", "SigPnd"],
  ["shared", "ShdPnd"],
  ["blocked", "SigBlk"],
  ["ignored", "SigIgn"],
  ["caught", "SigCgt"],
] as const
/** The signal with the number that the tables have for the end of a thread is an ordinary one there. */
const nameOf = (signal: number): string =>
  signal === Signal.CANCEL ? String(signal) : signalName(signal)
/** The words of the tables have 31 signals, a bit each from the second one on, and the first bit for the one that ends a thread. */
const FEW = (1n << BigInt(MAX_SIGNAL)) - 1n
const bitsOf = (mask: bigint): number =>
  (Number(mask & FEW) << 1) | Number((mask >> BigInt(LIBC_CANCEL - 1)) & 1n)

type SignalSource = Pick<Sandbox, "isFree" | "awaitReady" | "proc" | "handledBy">

/** Linux blocks the delivered signal before entering ran() in caller.c. A reply from
 * that process proves it has recorded the signal and restored the program's mask.
 * Never put another request behind a blocked call or send one to a stopped process. */
export function signalsOf(sandbox: SignalSource, caller: Caller, status: Status): Said {
  const blocked = BigInt(`0x${status.SigBlk}`)
  const caught = BigInt(`0x${status.SigCgt}`)
  if ((blocked & caught) !== 0n && sandbox.isFree(caller)) {
    sandbox.awaitReady(caller.process)
    status = linesOf(sandbox.proc(caller.pid, "status"))
  }
  const said: Record<string, string> = {}
  for (const [name, line] of SIGNAL_LINES) {
    // Waffle programs take a signal for which they have a handler only later.
    const handled = name === "shared" ? sandbox.handledBy(caller.process) : 0
    const mask = bitsOf(BigInt(`0x${status[line]}`)) | handled
    if (mask !== 0) said[name] = signalsIn(mask)
  }
  return said
}

class LinuxProcesses {
  readonly all = new Map<string, Said>()
  /** Descriptors that were told, for those that lead to the same open file. */
  private readonly told: { pid: number; fd: number; name: string }[] = []
  constructor(
    private readonly sandbox: Sandbox,
    private readonly observer: Observer,
    private readonly files: LinuxFiles,
    private readonly names: ReadonlyMap<Task, string>,
  ) {}
  async read(): Promise<void> {
    const live = new Map<number, string>()
    for (const [task, name] of this.names) {
      if (!this.isThere(task)) continue
      const { status, isOver } = await settledStatus(this.sandbox, task.pid)
      this.all.set(name, this.about(task, status, isOver))
      if (!isOver) live.set(task.pid, name)
    }
    for (const [pid, name] of live)
      for (const fd of this.sandbox.descriptorsOf(pid))
        this.all.set(`${name} fd ${fd}`, this.file(pid, fd, `${name} fd ${fd}`))
  }
  private isThere({ pid }: Task): boolean {
    try {
      this.sandbox.proc(pid, "stat")
      return true
    } catch {
      return false
    }
  }
  private about(task: Task, status: Status, isOver: boolean): Said {
    const caller = callerOf(task)
    const { pid } = caller
    const said: Record<string, string> = {
      state: isOver ? `over with ${ending(this.endOf(pid, Number(status.PPid)), nameOf)}` : "runs",
      group: insideOf(status.NSpgid!),
      session: insideOf(status.NSsid!),
    }
    if (isOver) return said
    const umask = octal(Number.parseInt(status.Umask!, 8), 0)
    if (umask !== undefined) said.umask = umask
    Object.assign(said, signalsOf(this.sandbox, caller, status))
    said["works in"] = this.placeOf(pid, "cwd")
    return said
  }
  /** Only its parent knows for sure. In `/proc` some versions of Linux tell the test 0 for a process that has changed its user. */
  private endOf(pid: number, parent: number): number {
    const callers = [OBSERVER].concat(
      Array.from(this.names.keys())
        .filter((task) => this.isThere(task))
        .map(callerOf),
    )
    const found = callers.find((one) => this.sandbox.outsideOf(one.pid) === parent)
    if (!found || !this.sandbox.isFree(found))
      throw new Error(`the parent of process ${pid} can't say now how that one has ended`)
    return endOf(this.sandbox, found, pid)
  }
  /** What a link in the folder of a process leads to. */
  private placeOf(pid: number, link: string): string {
    const { ino, dev } = this.sandbox.statOf(pid, link)
    return this.files.pathOfNumber(ino, dev) ?? "one without a name"
  }
  private file(pid: number, fd: number, name: string): Said {
    const info = linesOf(this.sandbox.proc(pid, `fdinfo/${fd}`))
    const flags = Number.parseInt(info.flags!, 8)
    const own: Record<string, string> = flags & O.CLOEXEC ? { "closes at exec": "" } : {}
    const same = this.told.find((one) => this.isSame(one, { pid, fd }))
    if (same) return { "same as": same.name, ...own }
    this.told.push({ pid, fd, name })
    const said: Record<string, string> = this.leadsTo(pid, fd)
    if (info.pos !== "0" && info.pos !== END_OF_DIRECTORY) said.at = info.pos!
    said.for = accessIn(flags)
    if (flags & O.APPEND) said.appends = ""
    if (flags & O.NONBLOCK) said["never waits"] = ""
    return { ...said, ...own }
  }
  private isSame(one: { pid: number; fd: number }, other: { pid: number; fd: number }): boolean {
    const FILE = 0
    return this.observer.sys(Sys.KCMP, [], one.pid, other.pid, FILE, one.fd, other.fd) === 0
  }
  private leadsTo(pid: number, fd: number): Record<string, string> {
    const target = this.sandbox.targetOf(pid, fd)
    if (target.startsWith("pipe:")) return { pipe: "0" }
    if (target.endsWith("/ptmx")) return { "the other side of terminal": "0" }
    if (target.endsWith("/dev/tty")) return { terminal: "0" }
    if (
      /\/\d+( \(deleted\))?$/.test(target) &&
      this.sandbox.statOf(pid, `fd/${fd}`).isCharacterDevice()
    )
      return { terminal: "0" }
    return { file: this.placeOf(pid, `fd/${fd}`) }
  }
}
function linesOf(text: string): Status {
  const parts = text.split("\n").map((line) => line.split(":\t"))
  return Object.fromEntries(parts.map(([name, value]) => [name!, value?.trim() ?? ""]))
}
/** The number of a process as those in the sandbox have it. The last one is of the innermost space. */
const insideOf = (numbers: string): string => numbers.split("\t").at(-1)!
function accessIn(flags: number): string {
  if (flags & O.PATH) return "its name"
  const ACCESS = 3
  return ["reading", "writing", "reading and writing", "nothing"][flags & ACCESS]!
}

export async function lookAt(
  { sandbox, observer, moments }: LinuxSystem,
  names: ReadonlyMap<Task, string>,
): Promise<{ look: Look; files: LinuxFiles }> {
  const files = new LinuxFiles(observer, moments)
  const processes = new LinuxProcesses(sandbox, observer, files, names)
  await processes.read()
  return { look: new Map(Array.from(files.all).concat(Array.from(processes.all))), files }
}
