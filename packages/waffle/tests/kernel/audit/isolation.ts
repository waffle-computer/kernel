import { BLOCK_BASE, KernelRows, MAX_FILES, TERMINAL_BASE } from "../core.ts"
import {
  BLOCK_BYTES,
  F,
  FD_CLOEXEC,
  FD_FILE,
  FD_PREOPEN,
  FILE_BASE,
  FileKind,
  G,
  I,
  Job,
  LEAVING,
  MAX_FDS,
  MAX_SIGNAL,
  MAX_TERMINALS,
  MAX_WORKERS,
  NONE,
  P,
  PIPE_BASE,
  PROC_BASE,
  ProcState,
  Signal,
  SMALL_PIPE_BYTES,
  T,
  W,
  WORKER_BASE,
  WorkerState,
} from "../../../kernel/tables/layout.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import { Head, IS_RETIRED, LOCK_NUMBER, UNDO_PAIRS } from "../../../kernel/tables/store.ts"
import { type KernelTables, processRow } from "./processes.ts"
import type { Tables } from "./tables.ts"
import { LAST_OWNER, Rule, type Say, within } from "./rule.ts"
import { fileIsolation } from "./file-isolation.ts"

const MOST = 40
const IN_USE = 1
const ALL_BLOCKED = -1
const UNCATCHABLE = (1 << Signal.KILL) | (1 << Signal.STOP)
const FD_BITS = FD_FILE | FD_CLOEXEC | FD_PREOPEN
function lockRules({ w }: Tables, say: Say): void {
  const holder = Atomics.load(w, Head.LOCK) & LOCK_NUMBER
  if (holder > LAST_OWNER) say(Rule.L1, `the lock is with ${holder}, which is nobody`)
  if ((w[Head.MOVED]! & 1) !== 0) say(Rule.L2, "names are moving")
  if (Math.abs(w[Head.UNDO]!) > UNDO_PAIRS) say(Rule.L4, `the undo log has ${w[Head.UNDO]} entries`)
}

function processRules(kernel: KernelTables, say: Say): void {
  const { at: sizes, words } = kernel
  const state = (slot: number): ProcState => words[processRow(slot) + P.State]!
  const lives = (slot: number): boolean =>
    within(slot, sizes.processes) &&
    (state(slot) === ProcState.Running || state(slot) === ProcState.Ready)
  const pids = new Map<number, number>()
  for (let slot = 0; slot < sizes.processes; slot++) {
    const row = processRow(slot)
    const at = (field: P): number => words[row + field]!
    const who = `process row ${slot}`
    // Who gets the row next clears no more than that.
    for (let fd = at(P.FdHigh); fd < MAX_FDS; fd++)
      if (at(P.Fds + fd) !== 0)
        say(Rule.P8, `${who} has descriptor ${fd}, its highest one is ${at(P.FdHigh) - 1}`)
    if (state(slot) === ProcState.Free) continue
    if (!within(state(slot), ProcState.Zombie + 1))
      say(Rule.P1, `${who} is in state ${state(slot)}`)
    const pid = at(P.Pid)
    const isGivenOut =
      pid >= KernelRows.FIRST_PID &&
      (words[G.PidsAgain] ? pid <= KernelRows.LAST_PID : pid < words[G.NextPid]!)
    if (!isGivenOut) say(Rule.P2, `${who} has number ${pid}, the next one is ${words[G.NextPid]}`)
    if (pids.has(pid)) say(Rule.P2, `${who} and ${pids.get(pid)} both have number ${pid}`)
    pids.set(pid, slot)
    if (at(P.Parent) !== NONE && !lives(at(P.Parent)))
      say(Rule.P3, `${who} has parent ${at(P.Parent)}, which does not live`)
    if (state(slot) === ProcState.Running) runningRules(words, who, at(P.Worker), say)
    if (state(slot) === ProcState.Ready && (at(P.Worker) !== NONE || at(P.Job) === Job.None))
      say(Rule.P5, `${who} waits for a Worker and has Worker ${at(P.Worker)}, job ${at(P.Job)}`)
    if (state(slot) === ProcState.Zombie) zombieRules(words, slot, say)
    if (at(P.Job) !== Job.None) jobRules(kernel, slot, say)
    for (let fd = 0; fd < MAX_FDS; fd++)
      if ((at(P.Fds + fd) & ~FD_BITS) !== 0)
        say(Rule.P8, `${who} descriptor ${fd} is ${at(P.Fds + fd)}`)
    signalRules(at, who, say)
    const terminal = at(P.Terminal) - 1
    if (terminal !== NONE && !within(terminal, MAX_TERMINALS))
      say(Rule.T1, `${who} has terminal ${terminal}`)
  }
}
function signalRules(at: (field: P) => number, who: string, say: Say): void {
  // A thread that is over holds off everything, so that no signal is left with it. The row of the first one stays.
  const isOver = at(P.Thread) === 0
  if (isOver && at(P.Blocked) !== ALL_BLOCKED)
    say(Rule.P9, `${who} is over and still takes signals`)
  const blocked = isOver ? 0 : at(P.Blocked)
  if (((blocked | at(P.Ignored) | at(P.Caught)) & UNCATCHABLE) !== 0)
    say(Rule.P9, `${who} holds off a signal that nobody can`)
  if ((at(P.Caught) & at(P.Ignored)) !== 0)
    say(Rule.P9, `${who} catches and ignores the same signal`)
  if ((at(P.Kill) !== LEAVING && !within(at(P.Kill), MAX_SIGNAL + 1)) || at(P.Critical) < 0)
    say(Rule.P9, `${who} is to end by ${at(P.Kill)}, depth ${at(P.Critical)}`)
}

function runningRules(words: Int32Array, who: string, worker: number, say: Say): void {
  // The driver runs as a process of the page in some tests.
  if (!within(worker, LAST_OWNER)) return say(Rule.P4, `${who} runs in Worker ${worker}`)
  if (worker >= MAX_WORKERS) return
  const state: WorkerState = words[WORKER_BASE + worker * W.WORDS + W.State]!
  if (state === WorkerState.Dead) say(Rule.P4, `${who} runs in Worker ${worker}, which has ended`)
}
function zombieRules(words: Int32Array, slot: number, say: Say): void {
  const row = PROC_BASE + slot * P.WORDS
  const open = words.subarray(row + P.Fds, row + P.Fds + MAX_FDS).findIndex((word) => word !== 0)
  if (words[row + P.Parent] === NONE)
    say(Rule.P6, `process row ${slot} has ended and nobody will ask for it`)
  // One whose Worker was told to stop keeps its files until that Worker is gone.
  const isHeld = words[row + P.HeldBy] !== 0
  if ((open >= 0 && !isHeld) || words[row + P.Cwd] !== 0)
    say(
      Rule.P6,
      `process row ${slot} has ended with descriptor ${open} and directory ${words[row + P.Cwd]}`,
    )
  if (words[row + P.Worker] !== NONE || words[row + P.Job] !== Job.None)
    say(Rule.P6, `process row ${slot} has ended and still has a Worker or a job`)
  if (words.subarray(BLOCK_BASE, TERMINAL_BASE).includes(slot + 1))
    say(Rule.P6, `process row ${slot} has ended and still has blocks`)
}
function jobRules({ at: sizes, words }: KernelTables, slot: number, say: Say): void {
  const row = PROC_BASE + slot * P.WORDS
  const first = words[row + P.JobBlock]!
  const count = Math.ceil(words[row + P.JobBytes]! / BLOCK_BYTES)
  if (count < 1 || first < 0 || first + count > sizes.blocks)
    return say(Rule.P7, `process row ${slot} has a job in blocks ${first} to ${first + count}`)
  for (let block = first; block < first + count; block++)
    if (words[BLOCK_BASE + block] !== slot + 1)
      say(
        Rule.P7,
        `process row ${slot} has a job in block ${block}, tag ${words[BLOCK_BASE + block]}`,
      )
}

const isTerminal = (words: Int32Array, terminal: number): boolean =>
  within(terminal, MAX_TERMINALS) && words[TERMINAL_BASE + terminal * T.WORDS + T.State] === IN_USE

const isPipe = ({ words, at }: KernelTables, pipe: number): boolean =>
  within(pipe, at.pipes) && words[PIPE_BASE + pipe * I.WORDS + I.State] === IN_USE

function fileRules(kernel: KernelTables, say: Say): void {
  const { words } = kernel
  for (let file = 0; file < MAX_FILES; file++) {
    const at = (field: F): number => words[FILE_BASE + file * F.WORDS + field]!
    const kind = at(F.Kind)
    if (kind === FileKind.Free) continue
    const name = FileKind[kind] ?? Kind[kind]
    if (name === undefined) say(Rule.F1, `file row ${file} is of kind ${kind}`)
    const isUntold = kind === Kind.FOLDER && at(F.Own) < 0
    if (at(F.Refs) < 1 && !isUntold)
      say(Rule.F2, `file row ${file} (${name ?? kind}) is open and nothing refers to it`)
    const end = kind === FileKind.PipeRead || kind === FileKind.PipeWrite
    if (end && !isPipe(kernel, at(F.Target)))
      say(Rule.F3, `file row ${file} is an end of pipe ${at(F.Target)}, which is free`)
    if (kind === FileKind.Terminal && !isTerminal(words, at(F.Target)))
      say(Rule.F3, `file row ${file} is terminal ${at(F.Target)}, which is free`)
  }
}

function pipeRules({ at: sizes, words }: KernelTables, say: Say): void {
  for (let pipe = 0; pipe < sizes.pipes; pipe++) {
    const at = (field: I): number => words[PIPE_BASE + pipe * I.WORDS + field]!
    if (at(I.State) === 0) continue
    const bytes = at(I.Bytes)
    const held = (at(I.Head) - at(I.Tail)) | 0
    if (at(I.Readers) + at(I.Writers) < 1) say(Rule.I1, `pipe ${pipe} is in use without an end`)
    // It begins in the small ring that belongs to it, and gets a block when it has more to hold.
    const isRight =
      at(I.Block) === NONE
        ? bytes === SMALL_PIPE_BYTES
        : bytes === BLOCK_BYTES && within(at(I.Block), sizes.blocks)
    if (!isRight) say(Rule.I2, `pipe ${pipe} has ${bytes} bytes from block ${at(I.Block)}`)
    if (held < 0 || held > bytes) say(Rule.I3, `pipe ${pipe} holds ${held} of ${bytes} bytes`)
  }
}
function terminalRules(kernel: KernelTables, say: Say): void {
  const { words } = kernel
  for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) {
    if (!isTerminal(words, terminal)) continue
    for (const field of [T.Input, T.Output]) {
      const pipe = words[TERMINAL_BASE + terminal * T.WORDS + field]!
      if (!isPipe(kernel, pipe))
        say(Rule.T2, `terminal ${terminal} uses pipe ${pipe}, which is free`)
    }
  }
}

function workerRules(
  { at: sizes, words }: KernelTables,
  { w }: Tables,
  quiet: boolean,
  say: Say,
): void {
  const lived = new Set<number>()
  for (let slot = 0; slot < sizes.processes; slot++)
    if (words[PROC_BASE + slot * P.WORDS + P.State] === ProcState.Running)
      lived.add(words[PROC_BASE + slot * P.WORDS + P.Worker]!)
  for (let worker = 0; worker < MAX_WORKERS; worker++) {
    const state: WorkerState = words[WORKER_BASE + worker * W.WORDS + W.State]!
    if (!within(state, WorkerState.Dead + 1)) say(Rule.W1, `Worker ${worker} is in state ${state}`)
    if ((w[Head.RETIRED + worker + 1]! & IS_RETIRED) !== 0 && state !== WorkerState.Dead)
      say(Rule.W2, `Worker ${worker} was told to stop and is ${WorkerState[state]}`)
    const pages = words[WORKER_BASE + worker * W.WORDS + W.Pages]!
    if (pages < 0) say(Rule.W4, `Worker ${worker} has ${pages} pages of memory`)
    if (quiet && state === WorkerState.Busy && !lived.has(worker))
      say(Rule.W3, `Worker ${worker} is busy and has no process`)
  }
}

/** Only the rules that nothing else checks. The lock is free or the caller's, and no change is half done. `quiet`: no program runs. */
export function isolationRules(kernel: KernelTables, files: Tables, quiet: boolean): string[] {
  const broken: string[] = []
  const say: Say = (rule, text) => void (broken.length < MOST && broken.push(`${rule}: ${text}`))
  lockRules(files, say)
  processRules(kernel, say)
  fileRules(kernel, say)
  pipeRules(kernel, say)
  terminalRules(kernel, say)
  workerRules(kernel, files, quiet, say)
  fileIsolation(kernel, files, quiet, say)
  return broken
}
