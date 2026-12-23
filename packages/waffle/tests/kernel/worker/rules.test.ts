/** Every new rule finds the fault it is for, says nothing about a system that is all right, and nothing while real programs run. */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { boot } from "../check.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import { FILE_CASES } from "../cases/file-cases.ts"
import { PROC_CASES } from "../cases/proc-cases.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import {
  Access,
  BLOCK_BASE,
  Errno,
  F,
  FILE_ACCESS,
  FILE_BASE,
  FileKind,
  FIRST_PID,
  G,
  I,
  Job,
  Kept,
  LAST_PID,
  MAX_FILES,
  NONE,
  P,
  PAGE_OWNER,
  PIPE_BASE,
  PROC_BASE,
  ProcState,
  T,
  TERMINAL_BASE,
  W,
  WORD_BYTES,
  WORKER_BASE,
  WorkerState,
  Task,
  DentryField as D,
  HandleField as H,
  Head,
  InodeField as N,
  PageField as Q,
  ROOT_INO,
} from "../core.ts"
import { CASES } from "../cases/shell-cases.ts"
import { brokenRules, LARGEST_FILE, newRules } from "./rules.ts"
import { QUARANTINE_TAG, wrongSteps } from "./steps.ts"

const WORKER = 0
const OTHER = 5
const LIMIT_MS = 100_000
let host: SuspendHost
let clean: Uint8Array
/** Rows of the things that the faults are planted in. */
const at = {
  parent: 0,
  child: 0,
  ended: 0,
  queued: 0,
  pipe: 0,
  pipeFile: 0,
  terminal: 0,
  file: 0,
  handle: 0,
  ino: 0,
  name: 0,
  cwdFile: 0,
}

const everything = (): Uint8Array => new Uint8Array(host.kernel.memory)
const proc = (slot: number, field: P): number => PROC_BASE + slot * P.WORDS + field
const file = (row: number, field: F): number => FILE_BASE + row * F.WORDS + field
const pipe = (row: number, field: I): number => PIPE_BASE + row * I.WORDS + field
const worker = (row: number, field: W): number => WORKER_BASE + row * W.WORDS + field

beforeAll(async () => {
  host = await boot()
  const { kernel, files, calls } = host
  const slot = kernel.createHost(WORKER)
  const me = new Task(slot, kernel.proc(slot, P.Pid))
  calls.enter(slot, ROOT_INO, "/")
  const [read, write] = kernel.pipe(slot, true) as readonly [number, number]
  const terminal = kernel.createTerminal(
    kernel.fileWord(kernel.file(slot, read), F.Object),
    kernel.fileWord(kernel.file(slot, write), F.Object),
    24,
    80,
  )
  kernel.openTerminal(slot, terminal, 0, (Access.Read | Access.Write) << FILE_ACCESS)
  files.putNow("/planted", new Uint8Array(40_000).fill(1))
  const fd = calls.openIn(me, ROOT_INO, "/planted", true, 0, Access.Read | Access.Write, 0, 0)
  const child = kernel.fork(slot)
  const ended = kernel.fork(slot)
  kernel.end(ended, 0)
  const queued = kernel.fork(slot)
  kernel.dispatchJob(
    queued,
    {
      kind: Job.Exec,
      module: 1,
      block: kernel.reserve(queued, 10),
      value: 0,
      bytes: 10,
      arena: 0,
      from: 0,
    },
    true,
  )
  const row = kernel.file(slot, fd)
  const handle = kernel.fileWord(row, F.Object)
  const ino = files.inoOf(handle)
  let name = 1
  while (files.nameOf(name) !== "planted") name++
  Object.assign(at, {
    parent: slot,
    child,
    ended,
    queued,
    pipeFile: kernel.file(slot, read),
    pipe: kernel.fileWord(kernel.file(slot, read), F.Object),
    terminal,
    file: row,
    handle,
    ino,
    name,
    cwdFile: kernel.proc(slot, P.Cwd) - 1,
  })
  clean = everything().slice()
}, LIMIT_MS)
afterAll(() => void everything().set(clean))

/** A word of the tables, or of the store. */
interface Words {
  readonly kernel: Int32Array
  readonly store: Int32Array
}
type Fault = readonly [rule: string, what: string, plant: (words: Words) => void]
const handleAt = (field: H): number => host.files.at.handle + at.handle * H.WORDS + field
const inodeAt = (field: N): number => host.files.at.inode + at.ino * N.WORDS + field
const nameAt = (field: D): number => host.files.at.dentry + at.name * D.WORDS + field
function setSize(store: Int32Array, size: number): void {
  new Float64Array(store.buffer, store.byteOffset)[inodeAt(N.SIZE) >> 1] = size
}

const FAULTS: readonly Fault[] = [
  ["L1", "the lock is with nobody", ({ store }) => (store[Head.LOCK] = 99)],
  ["L2", "names stay marked as moving", ({ store }) => store[Head.MOVED]!++],
  ["L4", "the undo log is longer than it can be", ({ store }) => (store[Head.UNDO] = 9000)],
  ["P1", "a state that does not exist", ({ kernel }) => (kernel[proc(at.child, P.State)] = 7)],
  [
    "P2",
    "two processes with one number",
    ({ kernel }) => (kernel[proc(at.child, P.Pid)] = kernel[proc(at.parent, P.Pid)]!),
  ],
  [
    "P2",
    "a number after the last one",
    ({ kernel }) => ((kernel[G.PidsAgain] = 1), (kernel[proc(at.child, P.Pid)] = LAST_PID + 1)),
  ],
  ["P2", "a number below zero", ({ kernel }) => (kernel[proc(at.child, P.Pid)] = -4)],
  ["P3", "a parent that is free", ({ kernel }) => (kernel[proc(at.child, P.Parent)] = 100)],
  [
    "P4",
    "a process in a Worker that ended",
    ({ kernel }) => (kernel[worker(WORKER, W.State)] = WorkerState.Dead),
  ],
  [
    "P5",
    "a queued process without a job",
    ({ kernel }) => (kernel[proc(at.queued, P.Job)] = Job.None),
  ],
  [
    "P6",
    "an ended process with a directory",
    ({ kernel }) => (kernel[proc(at.ended, P.Cwd)] = at.cwdFile + 1),
  ],
  [
    "P6",
    "an ended process that nobody asks for",
    ({ kernel }) => (kernel[proc(at.ended, P.Parent)] = NONE),
  ],
  [
    "P7",
    "a job in somebody else's block",
    ({ kernel }) => (kernel[BLOCK_BASE + kernel[proc(at.queued, P.JobBlock)]!] = at.child + 1),
  ],
  [
    "P8",
    "a descriptor with unknown bits",
    ({ kernel }) => (kernel[proc(at.child, P.Fds)]! |= 1 << 20),
  ],
  [
    "P8",
    "a descriptor above the highest one",
    ({ kernel }) => (kernel[proc(at.child, P.Fds) + kernel[proc(at.child, P.FdHigh)]!] = 1),
  ],
  ["P9", "SIGKILL is blocked", ({ kernel }) => (kernel[proc(at.child, P.Blocked)] = 1 << 9)],
  ["F1", "an unknown kind of file", ({ kernel }) => (kernel[file(at.pipeFile, F.Kind)] = 3)],
  [
    "F2",
    "an open file without a reference",
    ({ kernel }) => (kernel[file(at.pipeFile, F.Refs)] = 0),
  ],
  ["F3", "an end of a pipe that is free", ({ kernel }) => (kernel[pipe(at.pipe, I.State)] = 0)],
  [
    "F3",
    "a terminal that was closed is still open",
    ({ kernel }) => (kernel[TERMINAL_BASE + at.terminal * T.WORDS + T.State] = 0),
  ],
  [
    "I1",
    "a pipe without ends",
    ({ kernel }) => (kernel[pipe(at.pipe, I.Readers)] = kernel[pipe(at.pipe, I.Writers)] = 0),
  ],
  ["I2", "a pipe beyond the last block", ({ kernel }) => (kernel[pipe(at.pipe, I.Block)] = 96)],
  [
    "I3",
    "a pipe with more than it holds",
    ({ kernel }) => (kernel[pipe(at.pipe, I.Head)] = 70_000),
  ],
  [
    "T1",
    "a process of a terminal that does not exist",
    ({ kernel }) => (kernel[proc(at.child, P.Terminal)] = 40),
  ],
  [
    "T2",
    "a terminal on a free pipe",
    ({ kernel }) => (kernel[TERMINAL_BASE + at.terminal * T.WORDS + T.Input] = 50),
  ],
  ["W1", "a Worker in an unknown state", ({ kernel }) => (kernel[worker(OTHER, W.State)] = 9)],
  [
    "W4",
    "a Worker with less than no memory",
    ({ kernel }) => (kernel[worker(OTHER, W.Pages)] = -1),
  ],
  [
    "W2",
    "a Worker that was told to stop is idle",
    ({ kernel, store }) => (store[Head.RETIRED + OTHER + 1] = kernel[worker(OTHER, W.State)] = 1),
  ],
  ["X1", "a row with the handle of another", ({ store }) => store[handleAt(H.OWNER)]!++],
  [
    "X2",
    "a file that is a directory by its row",
    ({ kernel }) => (kernel[file(at.file, F.Kind)] = FileKind.Directory),
  ],
  [
    "X3",
    "a row that may write what its handle may not",
    ({ store }) => (store[handleAt(H.FLAGS)] = 0),
  ],
  [
    "X4",
    "a position below zero",
    ({ store }) =>
      (new Float64Array(store.buffer, store.byteOffset)[handleAt(H.POSITION) >> 1] = -1),
  ],
  [
    "X5",
    "a process that works in a file",
    ({ kernel }) => (kernel[proc(at.child, P.Cwd)] = at.file + 1),
  ],
  [
    "X6",
    "a handle of a Worker that cannot exist",
    ({ store }) => (store[handleAt(H.OWNER)] = MAX_FILES + 90),
  ],
  ["S1", "a name of 300 bytes", ({ store }) => (store[nameAt(D.LENGTH)] = 300)],
  [
    "S1",
    "a name that is ..",
    ({ store }) => ([store[nameAt(D.LENGTH)], store[nameAt(D.NAME)]] = [2, 0x2e2e]),
  ],
  ["S2", "a name in a file", ({ store }) => (store[nameAt(D.PARENT)] = at.ino)],
  ["S3", "a handle of a free inode", ({ store }) => (store[inodeAt(N.MODE)] = 0)],
  ["S4", "an unknown type", ({ store }) => (store[inodeAt(N.MODE)] = (6 << 16) | 0o644)],
  ["S5", "a size below zero", ({ store }) => setSize(store, -5)],
  ["S5", "a size that no page map holds", ({ store }) => setSize(store, LARGEST_FILE + 1)],
  ["S6", "a lock that nobody has", ({ store }) => (store[inodeAt(N.FLOCK)] = -1)],
  [
    "S7",
    "a page that is noted for another file",
    ({ store }) =>
      store[host.files.at.pageTable + store[inodeAt(N.DIRECT)]! * Q.WORDS + Q.INODE]!++,
  ],
  ["S7", "a page number outside the table", ({ store }) => (store[inodeAt(N.DIRECT)] = 1 << 24)],
  [
    "S10",
    "a name that comes after itself",
    ({ store }) => (store[nameAt(D.BUCKET_NEXT)] = at.name),
  ],
  ["S8", "more syncs done than wanted", ({ store }) => store[Head.SYNC_DONE]!++],
]

const ruleOf = (line: string): string => line.slice(0, line.indexOf(":"))
test("a system that is all right breaks no rule", () => {
  expect(newRules(host.kernel, host.files, false)).toEqual([])
})
for (const [rule, what, plant] of FAULTS) {
  test(`${rule} finds: ${what}`, () => {
    everything().set(clean)
    plant({ kernel: host.kernel.words, store: host.files.w })
    const found = newRules(host.kernel, host.files, false)
    everything().set(clean)
    expect(found.map(ruleOf)).toContain(rule)
  })
}

type Edit = readonly [
  rule: string,
  what: string,
  actor: number,
  before: (words: Int32Array) => void,
  after: (words: Int32Array) => void,
]
const nothing = (): void => {}
const WRONG_STEPS: readonly Edit[] = [
  [
    "C1",
    "an ended process runs again",
    WORKER,
    nothing,
    (w) => (w[proc(at.ended, P.State)] = ProcState.Running),
  ],
  [
    "C2",
    "another Worker ends a process",
    OTHER,
    nothing,
    (w) => (w[proc(at.child, P.State)] = ProcState.Zombie),
  ],
  [
    "C2",
    "another Worker collects a child",
    OTHER,
    nothing,
    (w) => (w[proc(at.ended, P.State)] = ProcState.Free),
  ],
  [
    "C2",
    "the page ends a process whose Worker lives",
    PAGE_OWNER,
    nothing,
    (w) => (w[proc(at.child, P.State)] = ProcState.Zombie),
  ],
  [
    "C3",
    "a process gets another parent",
    WORKER,
    nothing,
    (w) => (w[proc(at.child, P.Parent)] = at.queued),
  ],
  [
    "C3",
    "a stranger moves a process to another group",
    OTHER,
    nothing,
    (w) => w[proc(at.child, P.Group)]!++,
  ],
  [
    "C4",
    "another Worker takes a descriptor away",
    OTHER,
    nothing,
    (w) => (w[proc(at.child, P.Fds)] = 0),
  ],
  [
    "C4",
    "another Worker changes who a process is",
    OTHER,
    nothing,
    (w) => (w[proc(at.child, P.Uid)] = 7),
  ],
  [
    "C5",
    "an open pipe becomes a file",
    WORKER,
    nothing,
    (w) => (w[file(at.pipeFile, F.Kind)] = FileKind.Regular),
  ],
  [
    "C6",
    "an open pipe gets another block",
    WORKER,
    (w) => (w[pipe(at.pipe, I.Block)] = 3),
    (w) => (w[pipe(at.pipe, I.Block)] = 4),
  ],
  ["C6", "a pipe goes back", WORKER, (w) => (w[pipe(at.pipe, I.Tail)] = 9), nothing],
  [
    "C7",
    "a Worker frees a block that is kept for one that ends",
    WORKER,
    (w) => (w[BLOCK_BASE + 90] = QUARANTINE_TAG),
    nothing,
  ],
  [
    "C8",
    "a Worker ends another one",
    WORKER,
    nothing,
    (w) => (w[worker(OTHER, W.State)] = WorkerState.Dead),
  ],
]
const RIGHT_STEPS: readonly Edit[] = [
  [
    "",
    "a Worker takes a queued process",
    OTHER,
    nothing,
    (w) =>
      ([w[proc(at.queued, P.State)], w[proc(at.queued, P.Worker)]] = [ProcState.Running, OTHER]),
  ],
  [
    "",
    "the page ends a process whose Worker ended",
    PAGE_OWNER,
    nothing,
    (w) =>
      ([w[worker(WORKER, W.State)], w[proc(at.child, P.State)]] = [
        WorkerState.Dead,
        ProcState.Zombie,
      ]),
  ],
  ["", "anyone sends a signal", OTHER, nothing, (w) => (w[proc(at.child, P.Kill)] = 9)],
]
const tables = (): Int32Array =>
  new Int32Array(clean.buffer.slice(0, host.kernel.at.ringBytes) as ArrayBuffer)
for (const [rule, what, actor, change, then] of WRONG_STEPS.concat(RIGHT_STEPS)) {
  test(rule ? `${rule} finds: ${what}` : `allowed: ${what}`, () => {
    const [before, after] = [tables(), tables()]
    change(before)
    then(after)
    const found = wrongSteps(host.kernel.at, before, after, actor).map(ruleOf)
    if (rule === "") expect(found).toEqual([])
    else expect(found).toContain(rule)
  })
}

/** After every change of the tables, and all rules after every script. */
test(
  "real programs make only allowed steps and break no rule",
  async () => {
    everything().set(clean)
    const { kernel, files } = await boot().then((fresh) => (host = fresh))
    const words = kernel.at.ringBytes / WORD_BYTES
    let before = kernel.words.slice(0, words)
    let commits = 0
    const wrong: string[] = []
    const commit = kernel.commit.bind(kernel)
    kernel.commit = () => {
      const after = kernel.words.slice(0, words)
      commits++
      if (wrong.length < 20)
        wrong.push(
          ...wrongSteps(host.kernel.at, before, after, kernel.worker),
          ...(commits % 16 === 0
            ? newRules(kernel, files, false).filter((line) => !line.startsWith("L"))
            : []),
        )
      before = after
      commit()
    }
    for (const [script, , status = 0] of CASES.concat(FILE_CASES, PROC_CASES)) {
      const got = await sh(host, script)
      wrong.push(...brokenRules(kernel, files).map((line) => `${line} after ${script}`))
      expect([script, got.status]).toEqual([script, status])
    }
    console.log(`${commits} changes looked at, next number ${kernel.words[G.NextPid]}`)
    expect(wrong).toEqual([])
  },
  LIMIT_MS,
)

test("process numbers begin again after the last one, and none is given twice", () => {
  const { kernel } = host
  const first = kernel.createHost(WORKER)
  kernel.words[G.NextPid] = LAST_PID - 1
  const slots = Array.from({ length: 6 }, () => kernel.fork(first))
  const pids = slots.map((slot) => kernel.proc(slot, P.Pid))
  expect(pids.slice(0, 2)).toEqual([LAST_PID - 1, LAST_PID])
  expect(pids.every((pid) => pid >= FIRST_PID && pid <= LAST_PID)).toBe(true)
  const all = Array.from({ length: kernel.at.processes }, (_, slot) => slot)
    .filter((slot) => kernel.proc(slot, P.State) !== ProcState.Free)
    .map((slot) => kernel.proc(slot, P.Pid))
  expect(new Set(all).size).toBe(all.length)
  for (const slot of slots.concat(first)) kernel.end(slot, 0)
})

test("programs leave the page some processes, and after those it gets an error that changes nothing", () => {
  const { kernel } = host
  const first = kernel.createHost(WORKER)
  // It stands for a program, which gets no more than one.
  kernel.setProc(first, P.IsPage, 0)
  const programs = until(() => kernel.fork(first))
  expect(kernel.isFull).toBe(true)
  const own = until(() => kernel.createHost(WORKER))
  expect(own.length).toBe(Kept.Procs)
  const next = kernel.words[G.NextPid]
  expect(kernel.createHost(WORKER)).toBe(-Errno.AGAIN)
  expect(kernel.fork(first)).toBe(-Errno.AGAIN)
  expect(kernel.words[G.NextPid]).toBe(next)
  for (const slot of programs.concat(own, first)) kernel.end(slot, 0)
})

test("programs that open all pipes leave the page some, with room for their bytes and ends", () => {
  const { kernel } = host
  const page = kernel.createHost(WORKER)
  const slots = Array.from({ length: 4 }, () => kernel.fork(page))
  const open = (slot: number): number => {
    const made = kernel.pipe(slot, true)
    return typeof made === "number" ? made : made[0]
  }
  for (const slot of slots) until(() => open(slot))
  expect(open(kernel.fork(page))).toBe(-Errno.NFILE)
  expect(until(() => open(page)).length).toBe(Kept.Pipes)
  for (let slot = 0; slot < kernel.at.processes; slot++)
    if (kernel.proc(slot, P.State) !== ProcState.Free) kernel.end(slot, 0)
  expect(kernel.counts().pipes).toBe(0)
})
/** What `take` gives until it answers an error. */
function until(take: () => number): number[] {
  const taken: number[] = []
  for (let one = take(); one >= 0; one = take()) taken.push(one)
  return taken
}
