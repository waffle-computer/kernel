/**
 * The rules of TABLES.md that no other check covers. Each line it answers begins with the rule's number there. Together with
 * `Kernel.audit`, `auditFiles` and the store's `check` this is all we know that must hold.
 */
import {
  auditFiles,
  type Files,
  type Kernel,
  Access,
  BLOCK_BASE,
  BLOCK_BYTES,
  F,
  FD_CLOEXEC,
  FD_FILE,
  FD_PREOPEN,
  FILE_ACCESS,
  FILE_BASE,
  FILE_PATH_ONLY,
  FileKind,
  FIRST_PID,
  G,
  I,
  isStored,
  Job,
  LAST_PID,
  LEAVING,
  MAX_FDS,
  MAX_FILES,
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
  TERMINAL_BASE,
  W,
  WORKER_BASE,
  WorkerState,
  BUCKET_NAMES,
  DentryField as D,
  DIRECT_PAGES,
  HandleField as H,
  Head,
  InodeField as N,
  LoadField,
  LoadState,
  LONGEST_NAME,
  LONGEST_PATH,
  MapPage,
  NAME_LENGTH,
  PAGE,
  PAGE_WORDS,
  PageField as Q,
  UNDO_PAIRS,
  FileType,
  LockKind,
  OpenFlag,
} from "../core.ts"
import { check } from "../../store/check.ts"

/** What the page map of an inode can hold. */
export const LARGEST_FILE = (DIRECT_PAGES + PAGE_WORDS + PAGE_WORDS * PAGE_WORDS) * PAGE
const MOST = 40
/** The lock's owners: Workers from 1, then the page and the disk Worker. */
const LAST_OWNER = MAX_WORKERS + 2
const UNCATCHABLE = (1 << Signal.KILL) | (1 << Signal.STOP)
const FD_BITS = FD_FILE | FD_CLOEXEC | FD_PREOPEN
const FILE_TYPES: ReadonlySet<number> = new Set([
  FileType.DIR,
  FileType.FILE,
  FileType.LINK,
  FileType.CHAR,
])

type Say = (rule: string, text: string) => void
const within = (value: number, end: number): boolean => value >= 0 && value < end

function lockRules(kernel: Kernel, { w }: Files, say: Say): void {
  if (kernel.mutex.holder > LAST_OWNER)
    say("L1", `the lock is with ${kernel.mutex.holder}, which is nobody`)
  if ((w[Head.MOVED]! & 1) !== 0) say("L2", "names are moving")
  if (Math.abs(w[Head.UNDO]!) > UNDO_PAIRS) say("L4", `the undo log has ${w[Head.UNDO]} entries`)
}

function processRules(kernel: Kernel, say: Say): void {
  const { at: sizes, words } = kernel
  const row = (slot: number): number => PROC_BASE + slot * P.WORDS
  const state = (slot: number): ProcState => words[row(slot) + P.State]!
  const lives = (slot: number): boolean =>
    within(slot, sizes.processes) &&
    (state(slot) === ProcState.Running || state(slot) === ProcState.Ready)
  const pids = new Map<number, number>()
  for (let slot = 0; slot < sizes.processes; slot++) {
    const at = (field: P): number => words[row(slot) + field]!
    const who = `process row ${slot}`
    // Who gets the row next clears no more than that.
    for (let fd = at(P.FdHigh); fd < MAX_FDS; fd++)
      if (at(P.Fds + fd) !== 0)
        say("P8", `${who} has descriptor ${fd}, its highest one is ${at(P.FdHigh) - 1}`)
    if (state(slot) === ProcState.Free) continue
    if (!within(state(slot), ProcState.Zombie + 1)) say("P1", `${who} is in state ${state(slot)}`)
    const pid = at(P.Pid)
    const isGivenOut =
      pid >= FIRST_PID && (words[G.PidsAgain] ? pid <= LAST_PID : pid < words[G.NextPid]!)
    if (!isGivenOut) say("P2", `${who} has number ${pid}, the next one is ${words[G.NextPid]}`)
    if (pids.has(pid)) say("P2", `${who} and ${pids.get(pid)} both have number ${pid}`)
    pids.set(pid, slot)
    if (at(P.Parent) !== NONE && !lives(at(P.Parent)))
      say("P3", `${who} has parent ${at(P.Parent)}, which does not live`)
    if (state(slot) === ProcState.Running) runningRules(words, who, at(P.Worker), say)
    if (state(slot) === ProcState.Ready && (at(P.Worker) !== NONE || at(P.Job) === Job.None))
      say("P5", `${who} waits for a Worker and has Worker ${at(P.Worker)}, job ${at(P.Job)}`)
    if (state(slot) === ProcState.Zombie) zombieRules(words, slot, say)
    if (at(P.Job) !== Job.None) jobRules(kernel, slot, say)
    for (let fd = 0; fd < MAX_FDS; fd++)
      if ((at(P.Fds + fd) & ~FD_BITS) !== 0)
        say("P8", `${who} descriptor ${fd} is ${at(P.Fds + fd)}`)
    if (((at(P.Blocked) | at(P.Ignored) | at(P.Caught)) & UNCATCHABLE) !== 0)
      say("P9", `${who} holds off a signal that nobody can`)
    if ((at(P.Caught) & at(P.Ignored)) !== 0)
      say("P9", `${who} catches and ignores the same signal`)
    if ((at(P.Kill) !== LEAVING && !within(at(P.Kill), MAX_SIGNAL + 1)) || at(P.Critical) < 0)
      say("P9", `${who} is to end by ${at(P.Kill)}, depth ${at(P.Critical)}`)
    const terminal = at(P.Terminal) - 1
    if (terminal !== NONE && !within(terminal, MAX_TERMINALS))
      say("T1", `${who} has terminal ${terminal}`)
  }
}
function runningRules(words: Int32Array, who: string, worker: number, say: Say): void {
  // The driver runs as a process of the page in some tests.
  if (!within(worker, LAST_OWNER)) return say("P4", `${who} runs in Worker ${worker}`)
  if (worker >= MAX_WORKERS) return
  const state: WorkerState = words[WORKER_BASE + worker * W.WORDS + W.State]!
  if (state === WorkerState.Dead) say("P4", `${who} runs in Worker ${worker}, which has ended`)
}
function zombieRules(words: Int32Array, slot: number, say: Say): void {
  const row = PROC_BASE + slot * P.WORDS
  const open = words.subarray(row + P.Fds, row + P.Fds + MAX_FDS).findIndex((word) => word !== 0)
  if (words[row + P.Parent] === NONE)
    say("P6", `process row ${slot} has ended and nobody will ask for it`)
  // One whose Worker was told to stop keeps its files until that Worker is gone.
  const isHeld = words[row + P.HeldBy] !== 0
  if ((open >= 0 && !isHeld) || words[row + P.Cwd] !== 0)
    say(
      "P6",
      `process row ${slot} has ended with descriptor ${open} and directory ${words[row + P.Cwd]}`,
    )
  if (words[row + P.Worker] !== NONE || words[row + P.Job] !== Job.None)
    say("P6", `process row ${slot} has ended and still has a Worker or a job`)
  if (words.subarray(BLOCK_BASE, TERMINAL_BASE).includes(slot + 1))
    say("P6", `process row ${slot} has ended and still has blocks`)
}
function jobRules({ at: sizes, words }: Kernel, slot: number, say: Say): void {
  const row = PROC_BASE + slot * P.WORDS
  const first = words[row + P.JobBlock]!
  const count = Math.ceil(words[row + P.JobBytes]! / BLOCK_BYTES)
  if (count < 1 || first < 0 || first + count > sizes.blocks)
    return say("P7", `process row ${slot} has a job in blocks ${first} to ${first + count}`)
  for (let block = first; block < first + count; block++)
    if (words[BLOCK_BASE + block] !== slot + 1)
      say("P7", `process row ${slot} has a job in block ${block}, tag ${words[BLOCK_BASE + block]}`)
}

const isTerminal = (words: Int32Array, terminal: number): boolean =>
  within(terminal, MAX_TERMINALS) && words[TERMINAL_BASE + terminal * T.WORDS + T.State] === 1

function fileRules(kernel: Kernel, say: Say): void {
  const { at: sizes, words } = kernel
  for (let file = 0; file < MAX_FILES; file++) {
    const at = (field: F): number => words[FILE_BASE + file * F.WORDS + field]!
    const kind: FileKind = at(F.Kind)
    if (kind === FileKind.Free) continue
    if (FileKind[kind] === undefined) say("F1", `file row ${file} is of kind ${kind}`)
    if (at(F.Refs) < 1)
      say("F2", `file row ${file} (${FileKind[kind]}) is open and nothing refers to it`)
    const isPipe = kind === FileKind.PipeRead || kind === FileKind.PipeWrite
    if (
      isPipe &&
      !(
        within(at(F.Object), sizes.pipes) &&
        words[PIPE_BASE + at(F.Object) * I.WORDS + I.State] === 1
      )
    )
      say("F3", `file row ${file} is an end of pipe ${at(F.Object)}, which is free`)
    if (kind === FileKind.Terminal && !isTerminal(words, at(F.Object)))
      say("F3", `file row ${file} is terminal ${at(F.Object)}, which is free`)
  }
}

function pipeRules({ at: sizes, words }: Kernel, say: Say): void {
  for (let pipe = 0; pipe < sizes.pipes; pipe++) {
    const at = (field: I): number => words[PIPE_BASE + pipe * I.WORDS + field]!
    if (at(I.State) === 0) continue
    const bytes = at(I.Bytes)
    const held = (at(I.Head) - at(I.Tail)) | 0
    if (at(I.Readers) + at(I.Writers) < 1) say("I1", `pipe ${pipe} is in use without an end`)
    // It begins in the small ring that belongs to it, and gets a block when it has more to hold.
    const isRight =
      at(I.Block) === NONE
        ? bytes === SMALL_PIPE_BYTES
        : bytes === BLOCK_BYTES && within(at(I.Block), sizes.blocks)
    if (!isRight) say("I2", `pipe ${pipe} has ${bytes} bytes from block ${at(I.Block)}`)
    if (held < 0 || held > bytes) say("I3", `pipe ${pipe} holds ${held} of ${bytes} bytes`)
  }
}
function terminalRules({ at: sizes, words }: Kernel, say: Say): void {
  for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) {
    if (!isTerminal(words, terminal)) continue
    for (const field of [T.Input, T.Output]) {
      const pipe = words[TERMINAL_BASE + terminal * T.WORDS + field]!
      if (!within(pipe, sizes.pipes) || words[PIPE_BASE + pipe * I.WORDS + I.State] !== 1)
        say("T2", `terminal ${terminal} uses pipe ${pipe}, which is free`)
    }
  }
}

function workerRules({ at: sizes, words }: Kernel, { w }: Files, quiet: boolean, say: Say): void {
  const lived = new Set<number>()
  for (let slot = 0; slot < sizes.processes; slot++)
    if (words[PROC_BASE + slot * P.WORDS + P.State] === ProcState.Running)
      lived.add(words[PROC_BASE + slot * P.WORDS + P.Worker]!)
  for (let worker = 0; worker < MAX_WORKERS; worker++) {
    const state: WorkerState = words[WORKER_BASE + worker * W.WORDS + W.State]!
    if (!within(state, WorkerState.Dead + 1)) say("W1", `Worker ${worker} is in state ${state}`)
    if (w[Head.RETIRED + worker + 1] !== 0 && state !== WorkerState.Dead)
      say("W2", `Worker ${worker} was told to stop and is ${WorkerState[state]}`)
    const pages = words[WORKER_BASE + worker * W.WORDS + W.Pages]!
    if (pages < 0) say("W4", `Worker ${worker} has ${pages} pages of memory`)
    if (quiet && state === WorkerState.Busy && !lived.has(worker))
      say("W3", `Worker ${worker} is busy and has no process`)
  }
}

/** Between the two tables. */
function togetherRules(kernel: Kernel, { w, at }: Files, quiet: boolean, say: Say): void {
  const f = new Float64Array(w.buffer, w.byteOffset)
  const typeOf = (ino: number): number => w[at.inode + ino * N.WORDS + N.MODE]! >>> 16
  for (let row = 0; row < MAX_FILES; row++) {
    const kind: FileKind = kernel.fileWord(row, F.Kind)
    if (!isStored(kind)) continue
    const handle = kernel.fileWord(row, F.Object)
    const h = at.handle + handle * H.WORDS
    if (!within(handle - 1, at.handles - 1) || w[h + H.INODE] === 0 || w[h + H.OWNER] !== row + 1) {
      say("X1", `file row ${row} has handle ${handle}, which is not its own`)
      continue
    }
    const ino = w[h + H.INODE]!
    if (
      (kind === FileKind.Directory) !== (typeOf(ino) === FileType.DIR) ||
      (kind === FileKind.Device) !== (typeOf(ino) === FileType.CHAR)
    )
      say("X2", `file row ${row} is ${FileKind[kind]} and inode ${ino} is of type ${typeOf(ino)}`)
    const flags = kernel.fileWord(row, F.Flags)
    const mayWrite = ((flags >> FILE_ACCESS) & Access.Write) !== 0 && (flags & FILE_PATH_ONLY) === 0
    if (mayWrite && (w[h + H.FLAGS]! & OpenFlag.WRITE) === 0)
      say("X3", `file row ${row} may write, its handle ${handle} may not`)
    const position = f[(h + H.POSITION) >> 1]!
    if (!Number.isSafeInteger(position) || position < 0)
      say("X4", `handle ${handle} is at ${position}`)
  }
  for (let slot = 0; slot < kernel.at.processes; slot++) {
    const cwd = kernel.proc(slot, P.Cwd) - 1
    if (kernel.proc(slot, P.State) === (ProcState.Free as number) || cwd < 0) continue
    if (kernel.fileWord(cwd, F.Kind) !== (FileKind.Directory as number))
      say(
        "X5",
        `process row ${slot} works in file row ${cwd}, which is ${FileKind[kernel.fileWord(cwd, F.Kind)]}`,
      )
  }
  for (let handle = 1; handle < w[Head.HANDLE_HIGH]!; handle++) {
    const h = at.handle + handle * H.WORDS
    const worker = w[h + H.OWNER]! - 1 - MAX_FILES
    if (w[h + H.INODE] === 0 || worker < 0) continue
    if (quiet || worker >= LAST_OWNER)
      say("X6", `handle ${handle} is left over from Worker ${worker}`)
  }
}

function nameRules(files: Files, say: Say): void {
  const { w, at } = files
  for (let bucket = 0; bucket <= at.bucketMask; bucket++) {
    let steps = 0
    for (
      let d = w[at.buckets + bucket]!;
      d > 0 && d < at.dentries && steps++ < at.dentries;
      d = w[at.dentry + d * D.WORDS + D.BUCKET_NEXT]!
    ) {
      const e = at.dentry + d * D.WORDS
      const length = w[e + D.LENGTH]! & NAME_LENGTH
      if (length < 1 || length > LONGEST_NAME) {
        say("S1", `name ${d} has ${length} bytes`)
        continue
      }
      const name = files.nameOf(d)
      if (name === "." || name === ".." || name.includes("/") || name.includes("\0"))
        say("S1", `name ${d} is ${JSON.stringify(name)}`)
      const parent = w[e + D.PARENT]!
      const directory = at.inode + parent * N.WORDS
      if (
        !within(parent - 1, at.inodes - 1) ||
        w[directory + N.MODE]! >>> 16 !== FileType.DIR ||
        w[directory + N.NLINK] === 0
      )
        say(
          "S2",
          `name ${d} ${JSON.stringify(name)} is in ${parent}, which is no directory that exists`,
        )
    }
    if (steps > BUCKET_NAMES) say("S10", `bucket ${bucket} has ${steps} names`)
  }
}

function inodeRules({ w, at }: Files, say: Say): void {
  const f = new Float64Array(w.buffer, w.byteOffset)
  const locks = new Map<number, number>()
  for (let handle = 1; handle < w[Head.HANDLE_HIGH]!; handle++) {
    const h = at.handle + handle * H.WORDS
    const ino = w[h + H.INODE]!
    if (ino === 0) continue
    if (!within(ino - 1, at.inodes - 1) || w[at.inode + ino * N.WORDS + N.MODE] === 0)
      say("S3", `handle ${handle} is of inode ${ino}, which is free`)
    if (w[h + H.FLOCK] === LockKind.SHARED) locks.set(ino, (locks.get(ino) ?? 0) + 1)
    if (w[h + H.FLOCK] === LockKind.EXCLUSIVE) locks.set(ino, (locks.get(ino) ?? 0) - 1)
  }
  for (let ino = 1; ino < w[Head.INODE_HIGH]!; ino++) {
    const r = at.inode + ino * N.WORDS
    const mode = w[r + N.MODE]!
    if (mode === 0) continue
    const type = mode >>> 16
    const size = f[(r + N.SIZE) >> 1]!
    if (!FILE_TYPES.has(type)) say("S4", `inode ${ino} is of type ${type}`)
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > (type === FileType.LINK ? LONGEST_PATH : LARGEST_FILE)
    )
      say("S5", `inode ${ino} has ${size} bytes`)
    if (w[r + N.FLOCK] !== (locks.get(ino) ?? 0))
      say(
        "S6",
        `inode ${ino} has lock word ${w[r + N.FLOCK]}, its handles make ${locks.get(ino) ?? 0}`,
      )
    // What a link says stands in slots for names, which `check` counts.
    if (type === FileType.FILE) mapRules(w, at, ino, say)
  }
}
/** Every page that a file names is noted as this file's, at this place. A page only on disk stands there as minus its block. */
function mapRules(w: Int32Array, at: Files["at"], ino: number, say: Say): void {
  const r = at.inode + ino * N.WORDS
  const own = (page: number, index: number): boolean => {
    if (page <= 0) return false
    const q = at.pageTable + page * Q.WORDS
    if (page < at.pages && w[q + Q.INODE] === ino && w[q + Q.INDEX] === index) return true
    say(
      "S7",
      `inode ${ino} has page ${page} at ${index}, noted for ${page < at.pages ? `${w[q + Q.INODE]} at ${w[q + Q.INDEX]}` : "nobody"}`,
    )
    return false
  }
  const map = (page: number, which: number, first: number): void => {
    if (own(page, which))
      for (let i = 0; i < PAGE_WORDS; i++) own(w[at.page + page * PAGE_WORDS + i]!, first + i)
  }
  for (let i = 0; i < DIRECT_PAGES; i++) own(w[r + N.DIRECT + i]!, i)
  map(w[r + N.INDIRECT]!, MapPage.FIRST, DIRECT_PAGES)
  const double = w[r + N.DOUBLE]!
  if (!own(double, MapPage.MAPS)) return
  for (let i = 0; i < PAGE_WORDS; i++)
    map(
      w[at.page + double * PAGE_WORDS + i]!,
      MapPage.OTHERS - i,
      DIRECT_PAGES + (i + 1) * PAGE_WORDS,
    )
}

function requestRules({ at, w }: Files, say: Say): void {
  if (w[Head.SYNC_WANT]! - w[Head.SYNC_DONE]! < 0)
    say("S8", `${w[Head.SYNC_DONE]} syncs are done, ${w[Head.SYNC_WANT]} were wanted`)
  for (let load: number = Head.LOADS; load < at.undo; load += LoadField.WORDS) {
    if (!within(w[load + LoadField.STATE]!, LoadState.DONE + 1))
      say(
        "S8",
        `request ${(load - Head.LOADS) / LoadField.WORDS} is in state ${w[load + LoadField.STATE]}`,
      )
  }
}

/** Only the rules that nothing else checks. The lock is free or the caller's, and no change is half done. `quiet`: no program runs. */
export function newRules(kernel: Kernel, files: Files, quiet: boolean): string[] {
  const broken: string[] = []
  const say: Say = (rule, text) => void (broken.length < MOST && broken.push(`${rule}: ${text}`))
  lockRules(kernel, files, say)
  processRules(kernel, say)
  fileRules(kernel, say)
  pipeRules(kernel, say)
  terminalRules(kernel, say)
  workerRules(kernel, files, quiet, say)
  togetherRules(kernel, files, quiet, say)
  nameRules(files, say)
  inodeRules(files, say)
  requestRules(files, say)
  return broken
}

/** Every rule, on a system where no program runs. */
export function brokenRules(kernel: Kernel, files: Files): string[] {
  return kernel
    .audit()
    .concat(auditFiles(kernel, files), check(files), newRules(kernel, files, true))
}

/** Every rule that also holds while programs run. The caller has the lock, and has it no more afterwards. */
export function brokenRulesLocked(kernel: Kernel, files: Files): string[] {
  return kernel.audit(true).concat(newRules(kernel, files, false), check(files))
}
