/** The processes of a system, their descriptors, and what they wait for. */
import {
  Access,
  F,
  FD_CLOEXEC,
  FILE_BASE,
  FileKind,
  Job,
  MAX_FDS,
  NONE,
  P,
  PROC_BASE,
  ProcState,
} from "../../../../kernel/tables/layout.ts"
import { BLOCK_BASE, KernelRows } from "../../core.ts"
import { Kind } from "../../../../kernel/tables/kinds.ts"
import { OpenFlag } from "../../../../kernel/tables/files.ts"
import { FdFlag } from "../../../../kernel/abi/wire.ts"
import type { Tables } from "../../compared-tables.ts"
import { bytesIn } from "./bytes.ts"
import { Command } from "./fields.ts"
import type { FilesSeen } from "./files.ts"
import type { Said } from "./look.ts"
import { blockAt } from "./seen.ts"
import {
  ending,
  fieldsOf,
  isSaid,
  mask,
  named,
  newsOf,
  octal,
  rowOf,
  signalName,
  type Tell,
} from "./words.ts"

const { COMMAND_BASE, COMMAND_WORDS, FD_FILE, FD_PREOPEN, FILE_ACCESS, FILE_PATH_ONLY } = KernelRows
const { ChildNews, Futex, LEAVING, Left, LIMITS } = KernelRows
const signal: Tell = (value) => (value === 0 ? undefined : signalName(value & 0xff))
const lessOne: Tell = (value) => (value === 0 ? undefined : String(value - 1))
/** The words of `P` that only say how the kernel does it, and those that are told below in another way. */
const PROCESS = fieldsOf(
  P,
  {
    Umask: octal,
    Pending: mask,
    Shared: mask,
    Meanwhile: mask,
    Blocked: mask,
    Caught: mask,
    Ignored: mask,
    AfterMask: mask,
    Stopped: signal,
    NewsSignal: signal,
    Taken: signal,
    News: named(ChildNews),
    After: named(Job),
    Job: named(Job),
    Futex: named(Futex),
    NoChildWait: isSaid,
    NoChildStop: isSaid,
    IsPage: isSaid,
    FirstLeft: (value, at) => (value === Left.AllThreads ? "and all others" : isSaid(value, at)),
    Exit: (value) => (value === 0 ? undefined : ending(value - 1)),
    Terminal: lessOne,
    Memory: lessOne,
    KeptMemory: lessOne,
    App: lessOne,
    AfterIn: lessOne,
    HeldBy: lessOne,
  },
  [
    "State",
    "Status",
    "Kill",
    "Parent",
    "Home",
    "Wake",
    "NextThread",
    "Cwd",
    "Uid",
    "Gid",
    "SavedMask",
    "Suspended",
    "ChildPid",
    "ChildStatus",
    "FileLimit",
    "FileLimitHard",
    "Limits",
    "LimitPairs",
    "Fds",
    "FdHigh",
    "Uses",
    "UsesToo",
    "Program",
    "Closing",
    "AlarmBy",
    "AlarmAt",
    "AlarmEvery",
    "Asleep",
    "TtyUntil",
    "TtyCall",
    // The list already reports its waiters. Its byte address is private to the Rust tables.
    "WaitList",
    // Only the core in Rust has mapped files.
    "InTurn",
    "JobBlock",
    "JobArena",
    "JobFrom",
    "Version",
    "FutexTurn",
  ],
)
const OF_THE_PROCESS = [
  ["pid", P.Pid],
  ["group", P.Group],
  ["session", P.Session],
] as const
/** What a process may have open beside its descriptors. */
const HOLDS = [
  ["works in", P.Cwd],
  ["uses", P.Uses],
  ["uses too", P.UsesToo],
  ["runs the file", P.Program],
  ["still closes", P.Closing],
] as const
/** What the kernel usually has a file open for that no descriptor is for. The store has both of these only by their names. */
const [TO_READ, TO_RUN] = ["reading", "neither reading nor writing"] as const
const USUAL: Readonly<Record<string, string>> = { "works in": TO_READ, "runs the file": TO_RUN }
const FLAGS = [
  [FdFlag.APPEND, "appends"],
  [FdFlag.NONBLOCK, "never waits"],
] as const
const KINDS: Readonly<Record<number, string>> = {
  [FileKind.PipeRead]: "pipe",
  [FileKind.PipeWrite]: "pipe",
  [FileKind.Terminal]: "terminal",
  [Kind.TERMINAL]: "terminal",
  [Kind.MASTER]: "the other side of terminal",
  [Kind.SOCKET]: "socket",
  [Kind.EVENT]: "eventfd",
  [Kind.TIMER]: "timerfd",
  [Kind.SIGNAL]: "signalfd",
  [Kind.EPOLL]: "epoll",
  [Kind.FIFO]: "FIFO",
  [Kind.INOTIFY]: "inotify",
  [Kind.PROCESS]: "process file",
}
/** Those that have a number of their own in `Aux`. */
const NUMBERED: readonly number[] = [FileKind.Device, FileKind.Image]
/** How a process is called by the case. */
export type NameOf = (slot: number, pid: number) => string | undefined

const NAME_BYTES = 16

export class ProcessesSeen {
  private readonly names = new Map<number, string>()
  private readonly said = new Map<string, Said>()
  /** By which descriptor an open file is told. */
  private readonly told = new Map<number, string>()
  private readonly words: Int32Array
  private readonly doubles: Float64Array
  constructor(
    private readonly tables: Tables,
    private readonly files: FilesSeen,
    nameOf: NameOf,
  ) {
    const { kernel, at } = tables
    this.words = kernel
    this.doubles = new Float64Array(kernel.buffer, kernel.byteOffset, kernel.length >> 1)
    const slots = Array.from({ length: at.processes }, (_, slot) => slot)
    const used = slots.filter((slot) => this.word(slot, P.State) !== ProcState.Free)
    for (const slot of used) this.names.set(slot, this.nameIn(slot, nameOf))
    for (const slot of used) this.said.set(this.nameAt(slot), this.about(slot))
    for (const slot of used) if (this.word(slot, P.Home) === slot) this.descriptors(slot)
  }
  get all(): ReadonlyMap<string, Said> {
    return this.said
  }
  nameAt(slot: number): string {
    return this.names.get(slot) ?? `row ${slot}`
  }
  private word(slot: number, field: number): number {
    return this.words[PROC_BASE + slot * P.WORDS + field]!
  }
  private nameIn(slot: number, nameOf: NameOf): string {
    const home = this.word(slot, P.Home)
    const pid = this.word(home, P.Pid)
    const name = nameOf(home, pid) ?? `process ${pid}`
    return home === slot ? name : `thread ${this.word(slot, P.Thread)} of ${name}`
  }

  private about(slot: number): Said {
    const words = this.words
    const row = PROC_BASE + slot * P.WORDS
    const said: Record<string, string> = { state: this.stateOf(slot) }
    Object.assign(said, rowOf(words, row, PROCESS))
    // The number says nothing that the name doesn't, but whoever is new shows which one it got.
    if (this.word(slot, P.Home) === slot) {
      said.parent = this.parentOf(slot)
      said.user = `${this.word(slot, P.Uid)}:${this.word(slot, P.Gid)}`
      Object.assign(said, this.commandOf(slot))
    } else {
      Object.assign(said, this.commandOf(slot))
      this.withoutThoseOfItsProcess(slot, said)
    }
    this.waits(slot, said)
    this.start(slot, said)
    for (const [what, field] of HOLDS) {
      const file = this.word(slot, field)
      if (file !== 0) said[what] = this.fileIn(file - 1, USUAL[what])
    }
    const [childPid, status] = [this.word(slot, P.ChildPid), this.word(slot, P.ChildStatus)]
    if (childPid !== 0 || status !== 0)
      said["last child"] = `${childPid === 0 ? "nobody" : childPid} ${newsOf(status)}`
    const threads = this.threadsOf(slot)
    if (threads.length > 0) said["its threads"] = threads.join(" and ")
    this.limits(slot, said)
    const seer = this.word(slot, P.AlarmBy) - 1
    if (seer !== NONE) said.alarm = this.alarmOf(slot)
    if (seer !== NONE && seer !== slot) said["alarm seen to by"] = this.nameAt(seer)
    return said
  }
  /** Those beside the first one, in the order in which a signal looks for one that takes it. */
  private threadsOf(slot: number): readonly string[] {
    const found = new Set<number>()
    let next = this.word(slot, P.NextThread) - 1
    while (next !== NONE && next < this.tables.at.processes && !found.has(next)) {
      found.add(next)
      next = this.word(next, P.NextThread) - 1
    }
    return Array.from(found, (thread) =>
      this.word(thread, P.Home) === slot ? String(this.word(thread, P.Thread)) : `row ${thread}`,
    )
  }
  /** What a thread has in its row is mostly what its process has. */
  private withoutThoseOfItsProcess(slot: number, said: Record<string, string>): void {
    const home = this.word(slot, P.Home)
    const isSame = (field: P): boolean => this.word(slot, field) === this.word(home, field)
    for (const [name, field] of OF_THE_PROCESS) if (isSame(field)) delete said[name]
    const { runs } = this.commandOf(home)
    if (said.runs === runs) delete said.runs
    if (!isSame(P.Parent)) said.parent = this.parentOf(slot)
  }
  /** What the program that begins gets, or the thread. */
  private start(slot: number, said: Record<string, string>): void {
    const [job, block, length, arena, from] = [
      P.Job,
      P.JobBlock,
      P.JobBytes,
      P.JobArena,
      P.JobFrom,
    ].map((field) => this.word(slot, field)) as [number, number, number, number, number]
    if (job === Job.None) return
    if (length > 0) said.gets = bytesIn(this.bytesOf(blockAt(this.tables, block), length))
    if (length > 0 && this.words[BLOCK_BASE + block] !== slot + 1)
      said["what it gets is"] = "in a block of somebody else"
    if (arena !== 0) said["arena"] = String(arena)
    if (job === Job.Thread) said["in memory"] = String(from)
    else if (from !== 0) said["from"] = String(from)
    const contents = this.long(slot, P.Version)
    if (contents !== 0n) said["the program is of"] = this.files.momentOf(contents)
  }
  private stateOf(slot: number): string {
    const state = this.word(slot, P.State)
    if (state === ProcState.Zombie) return `over with ${ending(this.word(slot, P.Status))}`
    const kill = this.word(slot, P.Kill)
    if (kill !== 0) return kill === LEAVING ? "has to leave" : `is killed by ${signalName(kill)}`
    return state === ProcState.Running ? "runs" : "is ready"
  }
  private parentOf(slot: number): string {
    const parent = this.word(slot, P.Parent)
    return parent === NONE ? "none" : this.nameAt(parent)
  }
  private waits(slot: number, said: Record<string, string>): void {
    if (this.word(slot, P.Suspended) !== 0)
      said["puts back"] = mask(this.word(slot, P.SavedMask), 0) ?? "no signals"
    if (this.word(slot, P.TtyCall) !== 0) said["has begun on a terminal"] = ""
    // Who began earlier is woken earlier.
    if (this.word(slot, P.Futex) === Futex.Waiting)
      said["waits since turn"] = String(this.word(slot, P.FutexTurn))
  }
  private limits(slot: number, said: Record<string, string>): void {
    const [soft, hard] = [this.word(slot, P.FileLimit), this.word(slot, P.FileLimitHard)]
    if (soft !== 0 || hard !== 0)
      said["may have descriptors"] = `${soft & FD_FILE}/${hard & FD_FILE}`
    const set = this.word(slot, P.Limits)
    const pairs = new BigInt64Array(
      this.words.buffer,
      this.words.byteOffset +
        (PROC_BASE + slot * P.WORDS + P.LimitPairs) * Int32Array.BYTES_PER_ELEMENT,
      LIMITS * 2,
    )
    for (let limit = 0; limit < LIMITS; limit++)
      if ((set & (1 << limit)) !== 0)
        said[`limit ${limit}`] = `${pairs[limit * 2]}/${pairs[limit * 2 + 1]}`
  }
  private alarmOf(slot: number): string {
    const [at, every] = [P.AlarmAt, P.AlarmEvery].map(
      (field) => this.doubles[(PROC_BASE + slot * P.WORDS + field) >> 1]!,
    )
    return every === 0 ? `at ${at}` : `at ${at} and every ${every} ms`
  }
  private commandOf(slot: number): Said {
    const row = COMMAND_BASE + slot * COMMAND_WORDS
    const [path, args] = [
      this.words[row + Command.PATH_BYTES]!,
      this.words[row + Command.ARGUMENT_BYTES]!,
    ]
    const name = this.letters(row + Command.NAME, NAME_BYTES).split("\0", 1)[0]!
    const isChanging = (this.words[row + Command.SEQ]! & 1) !== 0
    const began = {
      began: this.files.momentIn(this.doubles[(row + Command.STARTED) >> 1]!),
      ...(isChanging && { "nobody can read what it runs": "" }),
    }
    if (path === 0 && name === "") return began
    const text = this.letters(row + Command.TEXT, path + args)
    return { ...began, runs: JSON.stringify([name, text.slice(0, path), text.slice(path)]) }
  }
  private letters(word: number, length: number): string {
    return String.fromCharCode(...this.bytesOf(word * Int32Array.BYTES_PER_ELEMENT, length))
  }
  private bytesOf(from: number, length: number): Uint8Array {
    return new Uint8Array(this.words.buffer, this.words.byteOffset + from, length)
  }
  /** A time of two words. */
  private long(slot: number, field: number): bigint {
    const row = PROC_BASE + slot * P.WORDS + field
    return (BigInt(this.words[row + 1]!) << 32n) | BigInt(this.words[row]! >>> 0)
  }

  private descriptors(slot: number): void {
    const high = Math.min(this.word(slot, P.FdHigh), MAX_FDS)
    for (let fd = 0; fd < high; fd++) {
      const word = this.word(slot, P.Fds + fd)
      if (word !== 0)
        this.said.set(`${this.nameAt(slot)} fd ${fd}`, this.descriptor(slot, fd, word))
    }
  }
  private descriptor(slot: number, fd: number, word: number): Said {
    const file = (word & FD_FILE) - 1
    const own: Record<string, string> = {}
    if (word & FD_CLOEXEC) own["closes at exec"] = ""
    if (word & FD_PREOPEN) own["was open at the start"] = ""
    const same = this.told.get(file)
    if (same !== undefined) return { "same as": same, ...own }
    this.told.set(file, `${this.nameAt(slot)} fd ${fd}`)
    return { ...this.openFile(file), ...this.inTheStore(file, false), ...own }
  }
  /** What the store has itself about an open file, and goes by, where the row of the kernel says something else. */
  private inTheStore(file: number, isByName: boolean): Record<string, string> {
    const row = FILE_BASE + file * F.WORDS
    const [kind, flags, target] = [F.Kind, F.Flags, F.Target].map(
      (field) => this.words[row + field]!,
    ) as [FileKind, number, number]
    if (!KernelRows.isStored(kind)) return {}
    const said: Record<string, string> = {}
    const [access, own] = [flags >>> FILE_ACCESS, this.files.flagsOf(target)]
    const isNameOnly = isByName || access === 0 || (flags & FILE_PATH_ONLY) !== 0
    for (const [text, here, there] of [
      ["appends", flags & FdFlag.APPEND, own & OpenFlag.APPEND],
      ["may write", access & Access.Write, own & OpenFlag.WRITE],
      ["has only its name", isNameOnly ? 1 : 0, own & OpenFlag.PATH],
    ] as const)
      if ((here !== 0) !== (there !== 0)) said[`${text} in the store`] = there === 0 ? "no" : "yes"
    if (!this.files.kindsOf(target).includes(kind)) said["as if it were"] = FileKind[kind] ?? "none"
    return said
  }
  /** By which descriptor an open file was told. */
  descriptorOf(file: number): string {
    return this.told.get(file) ?? "one without a descriptor"
  }
  /** An open file, as short as it can be told. `usual` is what the kernel has it open for, where that is always the same. */
  private fileIn(file: number, usual?: string): string {
    const { file: path, ...others } = this.openFile(file)
    if (path === undefined) return Object.entries(others).flat().join(" ")
    const odd = Object.entries(this.inTheStore(file, usual !== undefined))
    const more = (others.for === (usual ?? TO_READ) ? [] : [["for", others.for]]).concat(odd)
    return more.length === 0 ? path : `${path} (${more.map((one) => one.join(" ")).join(", ")})`
  }
  private openFile(file: number): Record<string, string> {
    const row = FILE_BASE + file * F.WORDS
    const [kind, flags, target, aux, watches] = [F.Kind, F.Flags, F.Target, F.Aux, F.Watches].map(
      (field) => this.words[row + field]!,
    ) as [number, number, number, number, number]
    const said: Record<string, string> = KernelRows.isStored(kind)
      ? this.files.handle(target)
      : { [KINDS[kind] ?? `kind ${kind}`]: String(target) }
    if (NUMBERED.includes(kind)) said[kind === FileKind.Device ? "device" : "program"] = String(aux)
    said.for = accessIn(flags)
    for (const [flag, text] of FLAGS) if (flags & flag) said[text] = ""
    if (watches !== 0) said["watched by"] = String(watches)
    return said
  }
}
function accessIn(flags: number): string {
  if (flags & FILE_PATH_ONLY) return "its name"
  const access = flags >>> FILE_ACCESS
  const both = [access & Access.Read ? "reading" : "", access & Access.Write ? "writing" : ""]
  return both.filter((one) => one !== "").join(" and ") || TO_RUN
}
