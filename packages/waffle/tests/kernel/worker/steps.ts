/**
 * Who may change which row in which state: the second half of TABLES.md. It compares the kernel's tables before and after one
 * change, or after some changes of the same owner. Words that a Worker changes without the lock are left out.
 */
import {
  BLOCK_BASE,
  F,
  FILE_BASE,
  FileKind,
  G,
  I,
  MAX_FDS,
  MAX_FILES,
  MAX_WORKERS,
  MOST_PIPES,
  MOST_PROCS,
  NONE,
  P,
  PAGE_OWNER,
  PIPE_BASE,
  PROC_BASE,
  ProcState,
  W,
  WORKER_BASE,
  WorkerState,
  type KernelLayout,
} from "../core.ts"

export const QUARANTINE_TAG = MOST_PROCS + 1 + MOST_PIPES
const { Free, Ready, Running, Zombie } = ProcState
/** From, to. Every other step is wrong, whoever makes it. */
const STATE_STEPS: ReadonlySet<string> = new Set(
  [
    [Free, Running],
    [Running, Ready],
    [Ready, Running],
    [Running, Zombie],
    [Running, Free],
    [Zombie, Free],
  ].map(String),
)
/** Only the Worker where a process lives changes these. */
const OWN: readonly P[] = [
  P.Umask,
  P.Caught,
  P.Ignored,
  P.SavedMask,
  P.Suspended,
  P.Critical,
  P.NoChildWait,
  P.Cwd,
  P.Terminal,
  P.FileLimit,
  P.FileLimitHard,
  P.Uid,
  P.Gid,
]

interface Step {
  readonly before: Int32Array
  readonly after: Int32Array
  /** The Worker's number, `PAGE_OWNER` or `DISK_OWNER`. */
  readonly actor: number
  readonly say: (rule: string, text: string) => void
}

/** Whether `actor` stands for this Worker: it is that one, or the page after it ended. */
function acts({ after, actor }: Step, worker: number): boolean {
  if (worker === actor) return true
  return (
    actor === PAGE_OWNER &&
    worker >= 0 &&
    worker < MAX_WORKERS &&
    after[WORKER_BASE + worker * W.WORDS + W.State] === WorkerState.Dead
  )
}

function processSteps(step: Step, slot: number): void {
  const { before, after, actor, say } = step
  const row = PROC_BASE + slot * P.WORDS
  const from: ProcState = before[row + P.State]!
  const to: ProcState = after[row + P.State]!
  if (from === Free)
    return void (
      to !== Free &&
      to !== Running &&
      say("C1", `process row ${slot} went from Free to ${ProcState[to]}`)
    )
  const isNew = before[row + P.Pid] !== after[row + P.Pid]
  // Several changes in one comparison: the row was freed and is another process now.
  if (isNew)
    return void (
      to === Free ||
      to === Running ||
      say("C1", `process row ${slot} is ${ProcState[to]} and another process`)
    )
  if (from !== to && !STATE_STEPS.has(String([from, to])))
    say("C1", `process row ${slot} went from ${ProcState[from]} to ${ProcState[to]}`)
  const home = before[row + P.Worker]!
  const parent = before[row + P.Parent]!
  const parentHome = parent === NONE ? NONE : before[PROC_BASE + parent * P.WORDS + P.Worker]!
  const isHome = acts(step, home)
  const isParent = parent !== NONE && acts(step, parentHome)
  const taken = from === Ready && to === Running && after[row + P.Worker] === actor
  if (from === Zombie && to === Free) {
    if (!isParent)
      say(
        "C2",
        `process row ${slot} was collected by ${actor}, its parent is in Worker ${parentHome}`,
      )
    return
  }
  if (from !== to && !isHome && !taken)
    say(
      "C2",
      `process row ${slot} went from ${ProcState[from]} to ${ProcState[to]} by ${actor}, it was in Worker ${home}`,
    )
  // Whoever loses the parent belongs to process number 1 from then on, if there is one.
  const isOrphan = after[row + P.Parent] === NONE || after[row + P.Parent] === after[G.First]! - 1
  if (after[row + P.Parent] !== parent && !(isOrphan && isParent))
    say("C3", `process row ${slot} got parent ${after[row + P.Parent]} from ${actor}`)
  if (after[row + P.Group] !== before[row + P.Group] && !isHome && !isParent)
    say("C3", `process row ${slot} got group ${after[row + P.Group]} from ${actor}`)
  if (isHome) return
  for (const field of OWN)
    if (before[row + field] !== after[row + field])
      say(
        "C4",
        `${P[field]} of process row ${slot} was changed by ${actor}, it is in Worker ${home}`,
      )
  for (let fd = 0; fd < MAX_FDS; fd++)
    if (before[row + P.Fds + fd] !== after[row + P.Fds + fd])
      say(
        "C4",
        `descriptor ${fd} of process row ${slot} was changed by ${actor}, it is in Worker ${home}`,
      )
}

function fileSteps({ before, after, say }: Step, file: number): void {
  const row = FILE_BASE + file * F.WORDS
  const from: FileKind = before[row + F.Kind]!
  const to: FileKind = after[row + F.Kind]!
  if (from === FileKind.Free || to === FileKind.Free || from === to) return
  if (from !== FileKind.Image || to !== FileKind.Regular)
    say("C5", `file row ${file} went from ${FileKind[from]} to ${FileKind[to]} while it was open`)
}

function pipeSteps({ before, after, say }: Step, pipe: number): void {
  const row = PIPE_BASE + pipe * I.WORDS
  if (before[row + I.State] === 0 || after[row + I.State] === 0) return
  // It gets a block when it has more to hold, and an empty one gives it back. Never one for another.
  const [from, to] = [before[row + I.Block]!, after[row + I.Block]!]
  if (from !== to && from !== NONE && to !== NONE)
    say("C6", `pipe ${pipe} went from block ${from} to ${to} while it was open`)
  for (const field of [I.Head, I.Tail])
    if (((after[row + field]! - before[row + field]!) | 0) < 0)
      say("C6", `${I[field]} of pipe ${pipe} went back`)
}

function blockSteps({ before, after, actor, say }: Step, block: number): void {
  const from = before[BLOCK_BASE + block]!
  const to = after[BLOCK_BASE + block]!
  if (from === to || actor === PAGE_OWNER) return
  if (from >= QUARANTINE_TAG || to >= QUARANTINE_TAG)
    say("C7", `block ${block} went from ${from} to ${to} by ${actor}, which only the page may do`)
}

function workerSteps({ before, after, actor, say }: Step, worker: number): void {
  const row = WORKER_BASE + worker * W.WORDS
  const from: WorkerState = before[row + W.State]!
  const to: WorkerState = after[row + W.State]!
  if (from === to || actor === PAGE_OWNER) return
  if (from === WorkerState.Dead || to === WorkerState.Dead)
    say(
      "C8",
      `Worker ${worker} went from ${WorkerState[from]} to ${WorkerState[to]} by ${actor}, which only the page may do`,
    )
  for (const field of [W.ModulesLow, W.ModulesHigh])
    if (before[row + field] !== after[row + field] && worker !== actor)
      say("C8", `modules of Worker ${worker} were changed by ${actor}`)
}

/** What was wrong about this step. Each line begins with the rule's number in TABLES.md. */
export function wrongSteps(
  sizes: KernelLayout,
  before: Int32Array,
  after: Int32Array,
  actor: number,
): string[] {
  const wrong: string[] = []
  const step: Step = {
    before,
    after,
    actor,
    say: (rule, text) => void wrong.push(`${rule}: ${text}`),
  }
  for (let slot = 0; slot < sizes.processes; slot++) processSteps(step, slot)
  for (let file = 0; file < MAX_FILES; file++) fileSteps(step, file)
  for (let pipe = 0; pipe < sizes.pipes; pipe++) pipeSteps(step, pipe)
  for (let block = 0; block < sizes.blocks; block++) blockSteps(step, block)
  for (let worker = 0; worker < MAX_WORKERS; worker++) workerSteps(step, worker)
  return wrong
}
