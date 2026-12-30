/** Start programs from outside, feed them and collect what they print. It is a process like any other. */
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { createHost, endProcess, forkProcess, setProcessWord } from "../processes.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import type { CombinedCalls, Kernel } from "../core.ts"
import { WaitFor } from "../../../kernel/tables/process.ts"
import {
  Access,
  FD_PREOPEN,
  F,
  FD_CLOEXEC,
  FILE_ACCESS,
  P,
  T,
  USER,
} from "../../../kernel/tables/layout.ts"
import { block, environment } from "../../../kernel/worker/hand-over.ts"

export type Sink = (bytes: Uint8Array) => void
export interface Launch {
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly stdin?: Uint8Array
  readonly stdout: Sink
  readonly stderr: Sink
  /**
   * Hand output over within the write instead of when the Worker next changes turn, up to a slice later. Whoever takes
   * times from output needs this, or short work looks shorter than it is.
   */
  readonly atOnce?: boolean
  /** Whom it runs as, in the group with the same number. `USER` when nobody says. */
  readonly user?: number
  /** It begins as process number 1. When it ends, or asks for it, the whole system does. See `whenOver`. */
  readonly isFirst?: boolean
  /** A terminal instead of pipes: `stdout` gets all of its output. */
  readonly terminal?: {
    readonly rows: number
    readonly columns: number
    readonly onReady: (terminal: Terminal) => void
  }
}
export interface ExitStatus {
  readonly code: number
  readonly signal: number
}
export interface Result {
  readonly out: string
  readonly err: string
  readonly status: number
  readonly ms: number
}
/** What the driver needs from the Worker it runs in. */
export interface Runner {
  readonly calls: CombinedCalls
  /** Resolves when something the process waits for may have happened. */
  wait(p: Task): Promise<void>
  /** Start the program of a new process. */
  startFirst(
    slot: number,
    path: string,
    argv: ReturnType<typeof block>,
    environ: ReturnType<typeof block>,
  ): Promise<void>
}
export const ENV = {
  PATH: "/usr/bin:/bin",
  HOME: "/home/user",
  TERM: "xterm-256color",
  TMPDIR: "/tmp",
  LC_ALL: "C",
}
export const DASH = "/usr/bin/dash"
const SIGNALLED = 128
const CHUNK = 65536
/** Descriptors above those that the program gets. */
const KEPT = 8
const CTRL_C = 3
const INTERRUPT = 2
const GIVEN = 4

interface Stream {
  readonly pipe: number
  readonly sink: Sink
  open: boolean
}

export class Terminal {
  constructor(
    private readonly calls: CombinedCalls,
    private readonly slot: number,
    readonly terminal: number,
  ) {}
  /** Bytes typed at it. */
  type(bytes: Uint8Array): void {
    const { kernel } = this.calls
    for (const byte of bytes) {
      if (byte === CTRL_C)
        kernel.killGroup(kernel.terminalWord(this.terminal, T.Foreground), INTERRUPT)
      else
        kernel.writePipe(
          this.slot,
          kernel.terminalWord(this.terminal, T.Input),
          true,
          new Uint8Array([byte]),
        )
    }
  }
}

export async function run(runner: Runner, launch: Launch): Promise<ExitStatus> {
  const { calls } = runner
  const { kernel, files } = calls
  const {
    argv,
    env,
    cwd = "/",
    stdin,
    stdout,
    stderr,
    terminal,
    atOnce,
    isFirst = false,
    user = USER,
  } = launch
  const slot = createHost(kernel, kernel.worker, user, user)
  const me = makeTask(slot, kernel.proc(slot, P.Pid))
  me.outside = true
  try {
    const failed = await files.patient(() => calls.enter(slot, ROOT_INO, cwd))
    if (failed < 0) throw new Error(`${cwd}: ${failed}`)
    /** A pipe whose end for the program is `target`. Answers its number; our own end stays open until we exec or end. */
    const pipe = (target: number, ours: 0 | 1): { pipe: number; end: number } => {
      // Use the page's constructor so the selected core owns the pipe and its attributes.
      const pairs = kernel.pipes(slot, 1)
      if (typeof pairs === "number") throw new Error(`no pipe: ${pairs}`)
      const pair = pairs[0]!
      const end = kernel.dup(slot, pair[ours], KEPT, false, true)
      const given = kernel.dup(slot, pair[1 - ours]!, KEPT, false, true)
      kernel.close(slot, pair[0])
      kernel.close(slot, pair[1])
      if (target >= 0) gifts.push([given, target])
      return { pipe: kernel.fileWord(kernel.file(slot, end), F.Target), end }
    }
    const gifts: [from: number, target: number][] = []
    const streams: Stream[] = []
    let input: { bytes: Uint8Array; pipe: number; end: number } | undefined
    let terminalAt = -1
    if (terminal) {
      const typed = pipe(-1, 1)
      const shown = pipe(-1, 0)
      terminalAt = kernel.createTerminal(typed.pipe, shown.pipe, terminal.rows, terminal.columns)
      if (terminalAt < 0) throw new Error("no room for another terminal")
      const fd = kernel.dup(
        slot,
        kernel.openTerminal(
          slot,
          terminalAt,
          FD_CLOEXEC,
          (Access.Read | Access.Write) << FILE_ACCESS,
        ),
        KEPT,
        false,
        true,
      )
      kernel.close(slot, 0)
      for (const target of [0, 1, 2]) gifts.push([fd, target])
      streams.push({ pipe: shown.pipe, sink: stdout, open: false })
    } else {
      if (stdin) input = { bytes: stdin, ...pipe(0, 1) }
      streams.push(
        { pipe: pipe(1, 0).pipe, sink: stdout, open: true },
        { pipe: pipe(2, 0).pipe, sink: stderr, open: true },
      )
    }
    const take = taker(kernel, slot, streams)
    if (atOnce) {
      calls.atOnce.set(slot, take)
      // From here on every write wakes this process, because each look ends with waiting for more.
      take()
    }
    for (const [from, target] of gifts) kernel.dup(slot, from, target, true, false)
    if (!terminal && !stdin) calls.openIn(me, ROOT_INO, "/dev/null", true, 0, Access.Read, 0, 0)
    calls.openIn(me, ROOT_INO, "/", true, 0, Access.Read, 0, 0, FD_PREOPEN)
    const child = forkProcess(kernel, slot)
    if (child < 0) throw new Error("no room for another process")
    if (isFirst && kernel.beFirst(child) < 0)
      throw new Error("this system has a process number 1 already")
    const pid = kernel.proc(child, P.Pid)
    setProcessWord(kernel, child, P.Group, pid)
    if (terminal) {
      setProcessWord(kernel, child, P.Terminal, terminalAt + 1)
      kernel.setTerminalWord(terminalAt, T.Foreground, pid)
      terminal.onReady(new Terminal(calls, slot, terminalAt))
    }
    // Our copies of what the program got. While one is open, a pipe never ends.
    for (let fd = 0; fd < GIVEN; fd++) if (kernel.fdWord(slot, fd)) kernel.close(slot, fd)
    for (const [from] of gifts) if (kernel.fdWord(slot, from)) kernel.close(slot, from)
    await runner.startFirst(child, argv[0]!, block(argv), block(environment(env)))
    const status = await collect(runner, me, pid, streams, take, input)
    if (terminalAt >= 0) kernel.freeTerminal(terminalAt)
    return { code: (status >> 8) & 0xff, signal: status & 0x7f }
  } finally {
    calls.atOnce.delete(slot)
    endProcess(kernel, slot, 0)
  }
}
/**
 * Hands over all that is in the pipes. It may do so within the call of a program, and leaves the word that this one waits for. Its
 * own reads may wake it once more, and the first one goes on then.
 */
function taker(kernel: Kernel, slot: number, streams: readonly Stream[]): () => void {
  const buffer = new Uint8Array(CHUNK)
  let takes = false
  return () => {
    if (takes) return
    takes = true
    const { parkedAt } = kernel
    try {
      for (const stream of streams)
        drain(stream, () => kernel.readPipe(slot, stream.pipe, false, buffer), buffer)
    } finally {
      kernel.parkedAt = parkedAt
      takes = false
    }
  }
}

async function collect(
  runner: Runner,
  me: Task,
  pid: number,
  streams: readonly Stream[],
  take: () => void,
  input: { bytes: Uint8Array; pipe: number; end: number } | undefined,
): Promise<number> {
  const { kernel } = runner.calls
  const { slot } = me
  const buffer = new Uint8Array(CHUNK)
  const out = new Int32Array(2)
  let status = -1
  let fed = 0
  for (;;) {
    // The first look decides what counts as seen: a wake-up between two of the calls below must not get lost.
    const seen = kernel.proc(slot, P.Wake)
    if (input && fed < input.bytes.length) {
      const n = kernel.writePipe(slot, input.pipe, false, input.bytes.subarray(fed))
      if (n !== BLOCK) fed = n < 0 ? input.bytes.length : fed + n
    }
    if (input && fed >= input.bytes.length) {
      kernel.close(slot, input.end)
      input = undefined
    }
    take()
    if (status < 0 && kernel.wait(slot, WaitFor.Pid, pid, true, out) === 0) status = out[1]!
    if (status >= 0 && !streams.some(({ open }) => open)) {
      for (const stream of streams)
        drain(stream, () => kernel.readPipe(slot, stream.pipe, true, buffer), buffer)
      return status
    }
    kernel.parkedAt = seen
    await runner.wait(me)
  }
}
function drain(stream: Stream, read: () => number, buffer: Uint8Array): void {
  for (let n = read(); n !== BLOCK; n = read()) {
    if (n > 0) {
      stream.sink(buffer.slice(0, n))
      continue
    }
    stream.open = false
    return
  }
}

export async function sh(
  runner: Runner,
  script: string,
  more: Partial<Launch> = {},
): Promise<Result> {
  const text = new TextDecoder()
  let out = ""
  let err = ""
  const started = performance.now()
  const exit = await run(runner, {
    argv: [DASH, "-c", script],
    env: ENV,
    cwd: "/work",
    stdout: (bytes) => void (out += text.decode(bytes)),
    stderr: (bytes) => void (err += text.decode(bytes)),
    ...more,
  })
  return {
    out,
    err,
    status: exit.signal ? SIGNALLED + exit.signal : exit.code,
    ms: performance.now() - started,
  }
}
