/**
 * What the calls cost that programs make most, in nanoseconds. A Wasm program makes them, see `caller.ts`, on a stack that the
 * engine can put aside where there is one, as in a page. `suites/costs.ts` puts both versions of the core beside each other in
 * any engine, and `two-builds.ts` two builds of the one in Rust.
 */
import { ProgramStarts } from "../program-start.ts"
import { WorkerJobs } from "../worker-jobs.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { setProcessWord, endProcess, forkChild, ProcessCalls } from "../processes.ts"
import type { Calls } from "../../../kernel/abi/calls.ts"
import { Jspi, newSeat, parkPlacement } from "../../../kernel/abi/placement.ts"
import {
  Clock,
  Guest,
  Open,
  Signal,
  SignalMode,
  WaitId,
  WaitOption,
  Whence,
} from "../../../kernel/abi/wire.ts"
import { RustCore } from "../../../kernel/core/core.ts"
import { type BytesOf, wordsOf } from "../../../kernel/core/source.ts"
import { loadModules, modulesFrom } from "../../../kernel/core/load.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { Ioctl, PtyFlag } from "../../../kernel/tables/termios.ts"
import { makePlace } from "../../../kernel/worker/program.ts"
import { bindOn } from "../../../kernel/core/host/bind.ts"
import { WorkerInRust } from "../../../kernel/core/host/worker-in-rust.ts"
import {
  type Binding,
  comparison,
  type WorkerCalls,
  type WorkerKernel,
} from "../../../kernel/worker/task/binding.ts"
import { type CombinedCalls, Files, formatFiles, Kernel, newMemory } from "../core.ts"
import { Durable } from "../../../kernel/tables/store.ts"
import { Job, P, THREAD_OVER, W, WORKER_BASE } from "../../../kernel/tables/layout.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { LockMode } from "../../../kernel/tables/file-locks.ts"
import { AT_CWD, idle, newProgramMemory, newTask, USERS, WORKER, World } from "../world.ts"
import { makerInTypeScript } from "../in-typescript.ts"
import { Command, Flock } from "./added.ts"
import { AREAS, buildOf, Core } from "./builds.ts"
import { callerOf, type Made, type Turns } from "./caller.ts"
import "./with-terminals.ts"
import { type Name as SocketName, socketCosts, WANTED as FOR_SOCKETS } from "./costs-sockets.ts"
import { EVENT_CALLS, eventCosts } from "./event-costs.ts"
import { eventsOf } from "./eventful.ts"
import { Rounds } from "./rounds.ts"
import { answering, madeInRust } from "./version.ts"
// For `sigtimedwait` in TypeScript.
import "./timers.ts"

const [WASI, FS, PROC] = ["wasi_snapshot_preview1", "runtime_fs", "runtime_proc"] as const
const WANTED = [
  [FS, "fd_filestat_ext"],
  [FS, "fd_filestat_set_mode"],
  [FS, "path_access"],
  [FS, "path_filestat_ext"],
  [FS, "path_filestat_set_mode"],
  [FS, "path_open_mode"],
  [FS, "path_create_directory_mode"],
  [FS, "path_mkfifo"],
  [FS, "fd_flock"],
  [FS, "fd_lock"],
  [WASI, "path_link"],
  [WASI, "path_readlink"],
  [WASI, "path_remove_directory"],
  [WASI, "path_rename"],
  [WASI, "path_symlink"],
  [WASI, "path_unlink_file"],
  [WASI, "fd_close"],
  [WASI, "fd_filestat_set_size"],
  [WASI, "fd_pread"],
  [WASI, "fd_pwrite"],
  [WASI, "fd_read"],
  [WASI, "fd_readdir"],
  [WASI, "fd_write"],
  [WASI, "fd_seek"],
  [PROC, "fd_dup"],
  [PROC, "signal_mask"],
  [PROC, "signal"],
  [PROC, "claim_signal"],
  [PROC, "sigtimedwait"],
  [PROC, "__waffle_wait32"],
  [PROC, "pipe2"],
  [PROC, "waitid"],
  [PROC, "clock_nanosleep"],
  [PROC, "tty_openpt"],
  [PROC, "tty_open_peer"],
  [PROC, "tty_ioctl"],
  // A program that can have threads lets go of its files when a call is over.
  ["wasi", "thread-spawn"],
  ...EVENT_CALLS,
] as const
const ALL_WANTED = [...WANTED, ...FOR_SOCKETS]
type Name = (typeof WANTED)[number][1] | SocketName

const KIB = 1024
const FILE_BYTES = 256 * KIB
const [PAGES, PROCESSES] = [1024, 64]
const DEEP = "/open/one/two/three/four"

/** A kernel as a Worker of a page has it. The one of `../world.ts` can be stopped at each step, and that costs time. */
async function newKernel(core: Core, bytesOf: BytesOf): Promise<WorkerCalls> {
  const at = kernelLayout({ pages: PAGES, processes: PROCESSES })
  const modules =
    core === Core.TYPESCRIPT
      ? undefined
      : await loadModules(modulesFrom(buildOf(core, bytesOf)), at, AREAS)
  const memory = modules ? wordsOf(modules) : newMemory(at)
  formatFiles(memory, at, Durable.NO)
  const binding: Binding = modules
    ? bindOn(new WorkerInRust(memory, at, WORKER), (around) => new RustCore(modules, around))
    : comparison(new Kernel(memory, at, WORKER), new Files(memory, at, WORKER + 1))
  const image = new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) })
  return binding.calls(image, idle)
}

const PROGRAM_PAGES = 8
/** Far from the 6 hours after which a time needs another word. */
const LEAST_TIME = 0xffff
/** The memory of a program with threads. */
const sharedMemory = (): WebAssembly.Memory =>
  new WebAssembly.Memory({ initial: PROGRAM_PAGES, maximum: PROGRAM_PAGES, shared: true })
const [FIRST_PLACE, ALIGNED] = [1024, 64]
/** A program of a process. What its calls need in its memory gets a place there. */
export class Program {
  private next = FIRST_PLACE
  private readonly place
  readonly memory: WebAssembly.Memory
  constructor(calls: WorkerCalls, task: Task, onPark: () => void, shared?: WebAssembly.Memory) {
    this.place = makePlace(
      {
        wanted: ALL_WANTED.map(([module, name]) => ({ module, name })),
        outside: { initial: PROGRAM_PAGES, maximum: PROGRAM_PAGES },
      },
      calls,
      parkPlacement(calls as Calls<Task>, onPark),
      calls.kernel.core as RustCore | undefined,
      shared,
    )
    this.memory = this.place.memory!
    this.place.guest.bind(this.memory)
    this.place.seat.proc = task
    this.place.beside?.enter(task.slot)
  }
  room(bytes: number): number {
    const at = this.next
    this.next += Math.ceil(bytes / ALIGNED) * ALIGNED
    if (this.next > this.memory.buffer.byteLength) throw new Error("the program is too small")
    return at
  }
  /** Where the text is, and its length. */
  text(text: string): readonly [at: number, bytes: number] {
    const bytes = new TextEncoder().encode(text)
    const at = this.room(bytes.length)
    new Uint8Array(this.memory.buffer).set(bytes, at)
    return [at, bytes.length]
  }
  /** Where a list with one piece is. */
  piece(bytes: number): number {
    const list = this.room(8)
    const [to, view] = [this.room(bytes), new DataView(this.memory.buffer)]
    view.setUint32(list, to, true)
    view.setUint32(list + 4, bytes, true)
    return list
  }
  call(name: Name, ...args: Made["args"]): Made {
    const [module] = ALL_WANTED.find(([, its]) => its === name)!
    return { call: this.place.imports[module]![name]!, args }
  }
  /** Wakes one thread that waits for a word, as `memory.atomic.notify` does. */
  wakes(word: number, into?: number): Made {
    const { beside, wake } = this.place
    const call = (beside?.wake ?? wake) as WebAssembly.ImportValue
    return { call, args: [word, 1, 0], ...(into === undefined ? {} : { into }) }
  }
  /** What runs when a signal has a handler. */
  handles(run: () => void): void {
    this.place.seat.dispatch = () => {
      run()
      return RAN
    }
  }
  once(...calls: readonly Made[]): void {
    const wrong = callerOf(this.memory, { calls })(1)
    if (wrong !== 0) throw new Error(`a call that prepares: ${wrong}`)
  }
  word(at: number): number {
    return new DataView(this.memory.buffer).getUint32(at, true)
  }
}

/** A new pipe that `program` reads `from`. `tell` writes a byte into it, by `waker`, and the numbers go to `out`. */
function pipeWith(
  waker: Program,
  program: Program,
  out: number,
): { readonly from: number; readonly tell: () => void } {
  program.once(program.call("pipe2", out, 0))
  const [from, into] = [program.word(out), program.word(out + 4)]
  const wakes = callerOf(waker.memory, {
    calls: [waker.call("fd_write", into, waker.piece(1), 1, waker.room(4))],
  })
  const tell = (): void => {
    if (wakes(1) !== 0) throw new Error("nobody is woken")
  }
  return { from, tell }
}

const STAT_BYTES = 96
/** What a program's dispatcher answers after a handler. */
const RAN = 1
const FOLLOW = 1
const [READ, READ_WRITE] = [0x2n, 0x42n]
const MODE = 0o666
/** So many names need less than half of that room. */
const [NAMES, LIST_BYTES] = [100, 8 * KIB] as const
/** Everything that is timed, by its name. */
function costsOf(calls: WorkerCalls): readonly Costs[] {
  const { kernel } = calls
  const { root, tasks } = worldOf(calls)
  const task = tasks[0]!
  // Before a file is open, because one that a child has too is read in another way.
  const [first, second] = childWithThreads(calls, task)
  const threaded = new Program(calls, first, () => {})
  const terminal = terminalOf(new Program(calls, childOf(calls, task), () => {}))
  let wake = (): void => {}
  const program = new Program(calls, task, () => wake())
  const waker = new Program(calls, task, () => {})
  const out = program.room(STAT_BYTES)

  const stat = (path: string, by = program): Turns => {
    const to = by === program ? out : by.room(STAT_BYTES)
    return {
      calls: [by.call("path_filestat_ext", AT_CWD, FOLLOW, ...by.text(path), to, STAT_BYTES)],
    }
  }
  const open = (path: string, flags = 0, rights = READ, by = program, to = out): Made => {
    const [at, size] = by.text(path)
    return by.call("path_open_mode", AT_CWD, FOLLOW, at, size, flags, rights, 0n, 0, MODE, to)
  }
  const close = program.call("fd_close", { word: out })
  const opened = (path: string, flags?: number, rights?: bigint, by = program): number => {
    const to = by === program ? out : by.room(4)
    by.once(open(path, flags, rights, by, to))
    return by.word(to)
  }
  const moved = (name: "fd_read" | "fd_write", fd: number, bytes: number, by = program): Made =>
    by.call(name, fd, by.piece(bytes), 1, by === program ? out : by.room(4))
  /** Goes through a file, and begins again at its end. */
  const through = (
    name: "fd_read" | "fd_write",
    fd: number,
    bytes: number,
    by = program,
  ): Turns => ({
    calls: [moved(name, fd, bytes, by)],
    most: Math.floor(FILE_BYTES / bytes),
    after: [by.call("fd_seek", fd, 0n, Whence.SET, by === program ? out : by.room(8))],
  })

  root.put("/open/file", new Uint8Array(FILE_BYTES).fill(7), MODE)
  root.mkdir(DEEP)
  root.put(`${DEEP}/file`, new Uint8Array(1), MODE)
  const file = opened("/open/file")
  const fileOfThreads = opened("/open/file", 0, READ, threaded)
  const written = opened("/open/written", Open.CREAT, READ_WRITE)
  const { from, tell } = pipeWith(waker, program, out)
  wake = tell

  const mask = program.room(8)
  new DataView(program.memory.buffer).setBigUint64(mask, 1n << BigInt(Signal.URG - 1), true)
  const noTime = program.room(16)
  const forkAndEnd = (): number => {
    endProcess(kernel, forkChild(kernel, task.slot), 0)
    return 0
  }
  const made = program.text("/open/made")
  const [here, there] = [program.text("/open/here"), program.text("/open/there")]
  program.once(open("/open/here", Open.CREAT, READ_WRITE))
  const rename = (from: readonly [number, number], to: readonly [number, number]): Made =>
    program.call("path_rename", AT_CWD, ...from, AT_CWD, ...to)
  const unlink = (path: readonly [number, number]): Made =>
    program.call("path_unlink_file", AT_CWD, ...path)
  const mkfifo = (path: readonly [number, number]): Made =>
    program.call("path_mkfifo", AT_CWD, ...path, MODE)
  program.once(mkfifo(program.text("/open/fifo")))
  const flock = (operation: Flock): Made => program.call("fd_flock", written, operation)
  const lock = (mode: LockMode): Made =>
    program.call("fd_lock", written, Command.SET, mode, Whence.SET, 0n, 1n, out)
  const signals = signalsOf(new Program(calls, childOf(calls, task), () => {}))
  const link = program.text("/open/link")
  program.once(program.call("path_symlink", ...here, AT_CWD, ...link))
  root.mkdir("/open/many")
  for (let i = 0; i < NAMES; i++) root.put(`/open/many/name-${i}`, new Uint8Array(1), MODE)
  const many = opened("/open/many", Open.DIRECTORY)
  const list = program.room(LIST_BYTES)
  // Others go on from the position of a file, and rely on its size.
  const [sought, sized] = [opened("/open/file"), opened("/open/sized", Open.CREAT, READ_WRITE)]
  const soughtByThreads = opened("/open/file", 0, READ, threaded)
  const outOfThreads = threaded.room(STAT_BYTES)
  const costs: Record<string, Turns> = {
    stat: stat("/open/file"),
    // The program works in `/open`.
    "stat, a relative name": stat("file"),
    // Another thread could go to another directory meanwhile, so the file is looked for under the lock.
    "stat, a relative name with two threads": stat("file", threaded),
    fstat: { calls: [program.call("fd_filestat_ext", file, out, STAT_BYTES)] },
    access: { calls: [program.call("path_access", AT_CWD, ...here, 0, FOLLOW)] },
    chmod: { calls: [program.call("path_filestat_set_mode", AT_CWD, ...here, FOLLOW, MODE)] },
    fchmod: { calls: [program.call("fd_filestat_set_mode", written, MODE)] },
    readlink: { calls: [program.call("path_readlink", AT_CWD, ...link, list, LIST_BYTES, out)] },
    lseek: { calls: [program.call("fd_seek", sought, 100n, Whence.SET, out)] },
    "list 100 names": { calls: [program.call("fd_readdir", many, list, LIST_BYTES, 0n, out)] },
    "pread 64 bytes": { calls: [program.call("fd_pread", file, program.piece(64), 1, 100n, out)] },
    // These take the lock when another thread could close the file meanwhile.
    "fstat with two threads": {
      calls: [threaded.call("fd_filestat_ext", fileOfThreads, outOfThreads, STAT_BYTES)],
    },
    "lseek with two threads": {
      calls: [threaded.call("fd_seek", soughtByThreads, 100n, Whence.SET, outOfThreads)],
    },
    "pread 64 bytes with two threads": {
      calls: [threaded.call("fd_pread", fileOfThreads, threaded.piece(64), 1, 100n, outOfThreads)],
    },
    "pwrite 64 bytes": {
      calls: [program.call("fd_pwrite", written, program.piece(64), 1, 100n, out)],
    },
    "make a file longer and shorter": {
      calls: [8192n, 100n].map((size) => program.call("fd_filestat_set_size", sized, size)),
    },
    "stat, five names": stat(`${DEEP}/file`),
    "open and close": { calls: [open("/open/file"), close] },
    "dup and close": {
      calls: [{ ...program.call("fd_dup", file, 20, 0), into: out }, close],
    },
    "signal mask": { calls: [program.call("signal_mask", BLOCK, mask, out)] },
    "read 64 bytes of a file": through("fd_read", file, 64),
    "read 4 KiB of a file": through("fd_read", file, 4 * KIB),
    "write 64 bytes into a file": through("fd_write", written, 64),
    "write 4 KiB into a file": through("fd_write", written, 4 * KIB),
    "write 5,000 bytes into a file": through("fd_write", written, 5000),
    "read 64 KiB of a file": through("fd_read", file, 64 * KIB),
    "write 64 KiB into a file": through("fd_write", written, 64 * KIB),
    // The position is taken for all of it at once.
    "read 64 KiB of a file with two threads": through("fd_read", fileOfThreads, 64 * KIB, threaded),
    "make and remove a file": {
      calls: [open("/open/made", Open.CREAT, READ_WRITE), close, unlink(made)],
    },
    "make and remove a directory": {
      calls: [
        program.call("path_create_directory_mode", AT_CWD, ...made, MODE),
        program.call("path_remove_directory", AT_CWD, ...made),
      ],
    },
    "make and remove a link": {
      calls: [program.call("path_symlink", ...here, AT_CWD, ...made), unlink(made)],
    },
    "give a file another name and take it away": {
      calls: [program.call("path_link", AT_CWD, 0, ...here, AT_CWD, ...made), unlink(made)],
    },
    "make and remove a FIFO": { calls: [mkfifo(made), unlink(made)] },
    "open and close a FIFO": { calls: [open("/open/fifo", 0, READ_WRITE), close] },
    "flock and unlock": { calls: [flock(Flock.EXCLUSIVE), flock(Flock.UNLOCK)] },
    "lock a byte and unlock it": { calls: [lock(LockMode.WRITE), lock(LockMode.NONE)] },
    "rename a file there and back": { calls: [rename(here, there), rename(there, here)] },
    "empty a file and write 64 bytes": {
      calls: [
        open("/open/again", Open.CREAT | Open.TRUNC, READ_WRITE),
        program.call("fd_write", { word: out }, program.piece(64), 1, out + 8),
        close,
      ],
    },
    "pipe, 1 byte there and back": throughOwnPipe(program, 1),
    "pipe, 4 KiB there and back": throughOwnPipe(program, 4 * KIB),
    // Some engines copy more slowly when the two places aren't aligned alike.
    "pipe, 4 KiB from an odd place": throughOwnPipe(program, 4 * KIB, 1),
    "pipe, 8 KiB there and back": throughOwnPipe(program, 8 * KIB),
    "pipe, 8 KiB with two threads": throughOwnPipe(threaded, 8 * KIB),
    ...socketCosts(program),
    // Without what an engine needs to put a program aside.
    "pipe, a read that waits and is woken": { calls: [moved("fd_read", from, 1)] },
    "sleep for no time": {
      calls: [program.call("clock_nanosleep", Clock.MONOTONIC, 0, noTime, out)],
    },
    "fork, exit and wait": {
      calls: [
        { call: forkAndEnd as WebAssembly.ImportValue, args: [] },
        program.call("waitid", WaitId.ALL, 0, WaitOption.EXITED, out),
      ],
    },
    "thread, started and over": {
      calls: [{ call: threadAndEnd(kernel, first.slot) as WebAssembly.ImportValue, args: [] }],
    },
  }
  return [
    {
      memory: program.memory,
      costs: { ...costs, ...costsOfRunning(kernel, childOf(calls, task)) },
    },
    signals,
    terminal,
    wordsOfThreads(calls, first, second),
  ]
}
/** What is timed in one program. */
interface Costs {
  readonly memory: WebAssembly.Memory
  readonly costs: Readonly<Record<string, Turns>>
}
/** What a Worker does whenever a program begins, waits and goes on. No program calls these, so each is a function around them. */
function costsOfRunning(kernel: WorkerKernel, { slot }: Task): Record<string, Turns> {
  const by = (work: () => void): Turns => {
    const call = (): number => (work(), 0)
    return { calls: [{ call: call as WebAssembly.ImportValue, args: [] }] }
  }
  const { changes } = kernel
  const programs = new ProgramStarts(kernel)
  const processes = new ProcessCalls(kernel)
  const [woken, mark] = [WORKER_BASE + kernel.worker * W.WORDS + W.Woken, 1 << slot]
  let units = 0
  const nobody = (): void => {}
  return {
    "a Worker's own: nothing": by(nobody),
    "a Worker's own: a clock stops and starts": by(() => {
      kernel.ran(slot, units++ & LEAST_TIME, 0.01, PROGRAM_PAGES)
      changes.wakesUp(slot)
    }),
    "a Worker's own: a thread falls asleep": by(() => changes.fallsAsleep(slot, units++)),
    "a Worker's own: a program that was woken": by(() => {
      Atomics.or(kernel.words, woken, mark)
      kernel.takeWoken(nobody)
    }),
    "a Worker's own: a thread runs, and stands still": by(() => {
      programs.setRunning(slot, true)
      programs.setRunning(slot, false)
      processes.stoodStill(slot)
    }),
  }
}
/** Signals that a program sends to itself. */
function signalsOf(program: Program): Costs {
  const [info, claimed, set] = [program.room(SIGINFO_BYTES), program.room(4), program.room(8)]
  const signal = (number: number, mode: number): Made => program.call("signal", number, mode)
  const claims = callerOf(program.memory, {
    calls: [{ ...program.call("claim_signal", info), into: claimed }],
  })
  program.once(signal(Signal.INT, SignalMode.HANDLE))
  program.handles(() => {
    if (claims(1) !== 0 || program.word(claimed) !== Signal.INT) throw new Error("no signal")
  })
  new DataView(program.memory.buffer).setBigUint64(set, 1n << BigInt(Signal.TERM - 1), true)
  program.once(program.call("signal_mask", BLOCK, set, 0))
  const handled = program.room(8)
  new DataView(program.memory.buffer).setBigUint64(handled, 1n << BigInt(Signal.INT - 1), true)
  const costs: Record<string, Turns> = {
    "signal, sent and handled": { calls: [signal(Signal.INT, SignalMode.RAISE)] },
    "signal, held back and let in": {
      calls: [
        program.call("signal_mask", BLOCK, handled, 0),
        signal(Signal.INT, SignalMode.RAISE),
        program.call("signal_mask", UNBLOCK, handled, 0),
      ],
    },
    "signal, sent and waited for": {
      calls: [
        signal(Signal.TERM, SignalMode.RAISE),
        program.call("sigtimedwait", set, claimed, info, 0),
      ],
    },
    "signals put off and let in": {
      calls: [signal(0, SignalMode.CRITICAL_ENTER), signal(0, SignalMode.CRITICAL_EXIT)],
    },
  }
  return { memory: program.memory, costs }
}
/** A terminal that one program has both sides of. */
function terminalOf(program: Program): Costs {
  const [out, settings] = [program.room(4), program.room(TERMIOS_BYTES)]
  program.once(program.call("tty_openpt", 0, out))
  const master = program.word(out)
  program.once(
    program.call("tty_ioctl", master, Ioctl.TIOCSPTLCK, settings),
    program.call("tty_open_peer", master, PtyFlag.NOCTTY, out),
  )
  const slave = program.word(out)
  const writes = (fd: number, text: string): Made => {
    const list = program.piece(text.length)
    const [to, bytes] = [program.word(list), new TextEncoder().encode(text)]
    new Uint8Array(program.memory.buffer).set(bytes, to)
    return program.call("fd_write", fd, list, 1, out)
  }
  const reads = (fd: number, bytes: number): Made =>
    program.call("fd_read", fd, program.piece(bytes), 1, out)
  /** Each line takes one byte more on its way. */
  const printed = (lines: number): Turns => ({
    calls: [writes(slave, LINE.repeat(lines)), reads(master, (LINE.length + 1) * lines)],
  })
  const costs: Record<string, Turns> = {
    "terminal, a line printed and seen": printed(1),
    "terminal, 200 lines at once printed and seen": printed(200),
    "terminal, a line typed, seen and read": {
      calls: [writes(master, "echo\r"), reads(master, LINE.length), reads(slave, LINE.length)],
    },
    "terminal, its settings": { calls: [program.call("tty_ioctl", slave, Ioctl.TCGETS, settings)] },
  }
  return { memory: program.memory, costs }
}
/** Two threads that wait for a word of their memory, as locks do. */
function wordsOfThreads(calls: WorkerCalls, first: Task, second: Task): Costs {
  const memory = sharedMemory()
  let wake = (): void => {}
  const waits = new Program(calls, first, () => wake(), memory)
  const wakes = new Program(calls, second, () => {}, memory)
  const [word, woken] = [waits.room(4), waits.room(4)]
  const wakesOne = callerOf(memory, { calls: [wakes.wakes(word, woken)] })
  wake = () => {
    if (wakesOne(1) !== 0 || waits.word(woken) !== 1) throw new Error("no thread is woken")
  }
  const costs: Record<string, Turns> = {
    "word, a wait that is woken": {
      calls: [waits.call("__waffle_wait32", word, 0, FOR_EVER, 0)],
    },
    "word, a wake that nobody waits for": { calls: [waits.wakes(word)] },
  }
  return { memory, costs }
}
/** A thread starts and is over, while its process goes on. */
function threadAndEnd(kernel: WorkerKernel, home: number): () => number {
  const programs = new ProgramStarts(kernel)
  const jobs = new WorkerJobs(kernel)
  return () => {
    if (programs.spawnThread(home, 0, 0) < 0) throw new Error("no thread")
    const slot = jobs.nextJob()
    jobs.finishJob(slot)
    endProcess(kernel, slot, THREAD_OVER)
    return 0
  }
}

const [BLOCK, UNBLOCK] = [0, 1] as const
/** The same for the calls that wait for several files. Their pipe is another one, because each write to it tells an `epoll`. */
function eventCostsOf(calls: WorkerCalls): Costs {
  eventsOf({ kernel: calls.kernel, calls })
  const task = worldOf(calls).tasks[0]!
  let wake = (): void => {}
  const program = new Program(calls, task, () => wake())
  const waker = new Program(calls, task, () => {})
  const out = program.room(8)
  const { from, tell } = pipeWith(waker, program, out)
  wake = tell
  const read = program.call("fd_read", from, program.piece(1), 1, out)
  return { memory: program.memory, costs: eventCosts(program, { fd: from, read }) }
}
const LINE = `${"a".repeat(79)}\n`
const [SIGINFO_BYTES, TERMIOS_BYTES] = [24, 60]
/** As a wait of a program says it. */
const FOR_EVER = -1n
/** Its own pipe, which begins where `before` bytes have left it. A program with threads keeps its open file over a call of several steps. */
function throughOwnPipe(program: Program, bytes: number, before = 0): Turns {
  const [ends, count] = [program.room(8), program.room(4)]
  program.once(program.call("pipe2", ends, 0))
  const [from, into] = [program.word(ends), program.word(ends + 4)]
  const thereAndBack = (size: number): Made[] => {
    const list = program.piece(size)
    return [
      program.call("fd_write", into, list, 1, count),
      program.call("fd_read", from, list, 1, count),
    ]
  }
  if (before > 0) program.once(...thereAndBack(before))
  return { calls: thereAndBack(bytes) }
}
function childOf({ kernel }: WorkerCalls, parent: Task): Task {
  const slot = forkChild(kernel, parent.slot)
  setProcessWord(kernel, slot, P.Worker, WORKER)
  return makeTask(slot, kernel.proc(slot, P.Pid))
}
/** A process with two threads. */
function childWithThreads(calls: WorkerCalls, parent: Task): readonly [first: Task, second: Task] {
  const { kernel } = calls
  const first = childOf(calls, parent)
  const jobs = new WorkerJobs(kernel)
  jobs.addModule(0, Job.Thread)
  jobs.begin()
  jobs.setIdle(false)
  if (new ProgramStarts(kernel).spawnThread(first.slot, 0, 0) < 0) throw new Error("no thread")
  const slot = jobs.nextJob()
  jobs.finishJob(slot)
  first.threaded = true
  return [first, makeTask(slot, first.pid, first.slot, kernel.proc(slot, P.Thread))]
}
/** The same system with a process of root, which works in `/open`. */
function worldOf(given: WorkerCalls): World {
  // `World` still declares the types of the comparison, see `newWorkerWith`.
  const calls = given as CombinedCalls
  const { files, kernel } = calls
  const tasks: Task[] = []
  const seat = newSeat(undefined as unknown as Task)
  const guest = new Guest()
  guest.bind(newProgramMemory())
  const core = kernel.core as RustCore | undefined
  const world = new World({
    seat,
    guest,
    calls,
    kernel,
    files,
    tasks,
    five: answering.five(calls, seat, guest),
    isForOneCall: false,
    stops: { meanwhile: undefined },
    maker: core ? (order) => madeInRust(core, order) : makerInTypeScript({ files }),
  })
  world.root.mkdir("/open")
  tasks.push(newTask(world, USERS[0]!))
  // As every program that somebody has started. A child that has only been forked reads from pipes in another way.
  setProcessWord(kernel, tasks[0]!.slot, P.Executed, 1)
  return world
}

const ROUNDS = 15
export type Times = Readonly<Record<string, number>>
/** Nanoseconds for each thing. */
export async function timesOf(core: Core, bytesOf: BytesOf): Promise<Times> {
  const calls = await newKernel(core, bytesOf)
  const all = costsOf(calls).concat(eventCostsOf(calls))
  const things = all.flatMap(({ memory, costs }) =>
    Object.entries(costs).map(([name, turns]) => {
      const run = callerOf(memory, turns)
      return { name, most: turns.most ?? 1, rounds: new Rounds(name, Jspi.promising?.(run) ?? run) }
    }),
  )
  for (let round = 0; round < ROUNDS; round++) for (const { rounds } of things) await rounds.next()
  return Object.fromEntries(
    things.map(({ name, most, rounds }) => [name, (rounds.fastest * 1e6) / most]),
  )
}
