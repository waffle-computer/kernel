import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { EACCES, ECANCELED, ENOENT, ENOEXEC, ENOMEM, SUCCESS } from "../core/control/errno.js"
import type { Runtime } from "../index.js"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import type { BrowserProcessBrokerOptions } from "../browser/process-broker/contracts.js"
import { runtimeKernelWorker } from "../browser/shared-fs.js"
import { bytes as byteCount, declareSharedMemoryPlatform } from "../memory/reservations.js"
import {
  ProcessExitKind,
  Signal,
  WaitIdOptions,
  WaitIdType,
  type ProcessExit,
} from "../proc/types.js"
import { defineProgramPackage, type PackageProgram } from "../programs/index.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { retainedEntries } from "./fixtures/retained-entries.js"
import { kernelWorkerClass, type KernelWorkerFake } from "./fixtures/runtime-kernel-worker.js"
import {
  answer,
  awaitWord,
  bytes,
  DONE,
  GO,
  keep,
  MAIN_FILESTAT,
  MAIN_READY,
  PATHS,
  pathSize,
  READY,
  set,
  spawnThread,
  threaded,
  THREAD_FILESTAT,
} from "./fixtures/sibling-guests.js"
import { ThreadedProgram, type ThreadedCommand } from "./fixtures/threaded-program.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { InProcessOwnerWorker } from "./owner-page-helpers.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"
import { IdentityCounter } from "../vfs/transport/lane-layout.js"

// A program may fail to start a command as often as it likes: the parent keeps its filesystem,
// sees every failure's own errno, can still start a command that exists, and nothing of a failed
// start stays in the page, the process owner or the filesystem kernel.

const HANG_MS = 300_000
/** Starts in flight together. */
const BATCH = 16
/** Lanes until a table of 4,096 owner slots came back to the first one. */
const FORMER_OWNER_SLOTS = 4_095
/** Enough to pass the parent's former slot from just below it. */
const CROSSING_STARTS = 2 * BATCH

const REQUEST = 3072
const JOB_FIELD = `"job":`
const PIDS = 4096
const POLL = 4608
const WAIT = 4672
const POLL_CHILD_START = 6
const CHILD_EXIT = 7
const PROGRAM = "/bin/child"
/** The same file from the preopened root. */
const PROGRAM_FILE = "bin/child"
const MISSING = "/bin/missing"
/** A program whose bytes do not arrive while a test runs, so no start of it gets to launch. */
const HELD = "/bin/held"

/** Slots the guest answers in. */
const Answer = {
  UNEXPECTED: 0,
  LAST_STATUS: 1,
  MAIN_PATH: 2,
  THREAD_PATH: 3,
  FINAL_START: 4,
  FINAL_EXIT: 5,
} as const
/** The page answers main's pause with its number here. */
const RESUME = 84
/** Starts in each round of a test that counts what they leave. */
const ROUND_STARTS = 4 * BATCH
/** Room for every image of a test: the page takes some back only after a garbage collection. */
const AMPLE_BUDGET_BYTES = 64 * 1024 ** 3
/** Below the 4 GiB that `/bin/big` declares. */
const SMALL_BUDGET_BYTES = 512 * 1024 ** 2
/**
 * The filesystem kernel keeps one small record for every context there ever was, so that nothing
 * late can attach to a finished process.
 */
const CONTEXT_TOMBSTONES = "kernel.processTable.processes"
/** How long the page's and the owner's cleanup gets to come to rest. */
const SETTLE_MS = 20

interface Start {
  readonly executable: string
  /** What `start_status` may answer once the start settled. */
  readonly statuses: readonly number[]
  /** Kill each child while its program is still loading. */
  readonly kill?: boolean
  /** Never call `release_start_status`, as libc always does. */
  readonly keepReceipts?: boolean
  readonly budgetBytes?: number
}

const request = (executable: string) =>
  JSON.stringify({
    executable,
    argv: [executable],
    env: {},
    cwd: "/",
    // The guest writes its own job here, as libc starts a command.
    job: 0,
    exactDescriptors: true,
    observeStart: true,
  })

/** Put `executable`'s request in place, in the caller's own job. */
function placeRequest(executable: string): string {
  const text = request(executable)
  const digit = REQUEST + text.indexOf(JOB_FIELD) + JOB_FIELD.length
  return `
    ${bytes(REQUEST, text)}
    (if (i32.gt_u (call $job_of (i32.const 0)) (i32.const 9)) (then unreachable))
    (i32.store8 (i32.const ${digit}) (i32.add (i32.const 48) (call $job_of (i32.const 0))))`
}

const IMPORTS = `
  (import "runtime_proc" "job_of" (func $job_of (param i32) (result i32)))
  (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
  (import "runtime_proc" "start_status" (func $start_status (param i32) (result i32)))
  (import "runtime_proc" "release_start_status" (func $release_start_status (param i32) (result i32)))
  (import "runtime_proc" "poll" (func $poll (param i32 i32 i32 i32) (result i32)))`

/** `$starts` makes `$count` starts, collects each as libc does, and counts unexpected answers. */
function declarations({ executable, statuses, kill, keepReceipts }: Start): string {
  const expected = statuses.map(
    (status) => `(br_if $as_expected (i32.eq (local.get $status) (i32.const ${status})))`,
  )
  const pid = `(i32.load (i32.add (i32.const ${PIDS}) (i32.shl (local.get $at) (i32.const 2))))`
  return `
    (func $settled (param $pid i32) (result i32) (local $status i32)
      (loop $again
        (local.set $status (call $start_status (local.get $pid)))
        (if (i32.eq (local.get $status) (i32.const -6)) (then
          (i32.store (i32.const ${POLL}) (i32.const ${POLL_CHILD_START}))
          (i32.store (i32.const ${POLL + 4}) (local.get $pid))
          (i64.store (i32.const ${POLL + 8}) (i64.const 0))
          (drop (call $poll (i32.const ${POLL}) (i32.const 1) (i32.const -1) (i32.const ${POLL + 16})))
          (br $again))))
      ${keepReceipts ? "" : "(drop (call $release_start_status (local.get $pid)))"}
      (drop (call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $pid) (i32.const ${WaitIdOptions.WEXITED}) (i32.const ${WAIT})))
      (local.get $status))
    (func $pause (param $number i32) (local $seen i32)
      (i32.atomic.store (i32.const ${MAIN_READY}) (local.get $number))
      (block $resumed (loop $again
        (local.set $seen (i32.atomic.load (i32.const ${RESUME})))
        (br_if $resumed (i32.eq (local.get $seen) (local.get $number)))
        (drop (memory.atomic.wait32 (i32.const ${RESUME}) (local.get $seen) (i64.const -1)))
        (br $again))))
    (func $check (param $status i32)
      (i32.store (i32.const ${answer(Answer.LAST_STATUS)}) (local.get $status))
      (block $as_expected
        ${expected.join("\n")}
        (i32.store (i32.const ${answer(Answer.UNEXPECTED)})
          (i32.add (i32.load (i32.const ${answer(Answer.UNEXPECTED)})) (i32.const 1)))))
    (func $starts (param $count i32) (local $at i32) (local $errno i32)
      (loop $batch
        (local.set $at (i32.const 0))
        (loop $start
          (i32.store (i32.add (i32.const ${PIDS}) (i32.shl (local.get $at) (i32.const 2)))
            (call $spawn (i32.const ${REQUEST}) (i32.const ${request(executable).length})))
          ${kill ? `(drop (call $kill ${pid} (i32.const ${Signal.SIGKILL})))` : ""}
          (local.set $at (i32.add (local.get $at) (i32.const 1)))
          (br_if $start (i32.lt_u (local.get $at) (i32.const ${BATCH}))))
        (local.set $at (i32.const 0))
        (loop $collect
          (call $check (call $settled ${pid}))
          (local.set $at (i32.add (local.get $at) (i32.const 1)))
          (br_if $collect (i32.lt_u (local.get $at) (i32.const ${BATCH}))))
        (local.set $errno ${pathSize(PATHS, PROGRAM_FILE.length, MAIN_FILESTAT)})
        (if (local.get $errno) (then ${keep(Answer.MAIN_PATH, "(local.get $errno)")}))
        (local.set $count (i32.sub (local.get $count) (i32.const ${BATCH})))
        (br_if $batch (i32.gt_s (local.get $count) (i32.const 0)))))`
}

/** Main stops here until the page resumes it. */
const pause = (number: number) => `(call $pause (i32.const ${number}))`
const startMany = (count: number) => `(call $starts (i32.const ${count}))`

/** Start the program that exists, and keep how its start and its run ended. */
const finalStart = `
  ${placeRequest(PROGRAM)}
  ${keep(Answer.FINAL_START, `(call $settled (call $spawn (i32.const ${REQUEST}) (i32.const ${request(PROGRAM).length})))`)}
  ${keep(Answer.FINAL_EXIT, `(i32.load (i32.const ${WAIT + 8}))`)}`

/** Waits beside main's starts, then uses the filesystem itself. */
const THREAD = `
  ${set(READY)}
  ${awaitWord(GO)}
  ${keep(Answer.THREAD_PATH, pathSize(PATHS, PROGRAM_FILE.length, THREAD_FILESTAT))}`
const START_THREAD = `${spawnThread()} ${awaitWord(READY)}`
const JOIN_THREAD = `${set(GO)} ${awaitWord(DONE)}`

const exits = (code: number) =>
  compileWat(
    "failed-starts-child",
    `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
      (memory (export "memory") 1 1)
      (func (export "_start") (call $proc_exit (i32.const ${code}))))`,
  )

// The page reports each failed start on the console, and these tests make thousands.
let reports: ReturnType<typeof spyOn> | undefined
beforeEach(() => {
  reports = spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  reports?.mockRestore()
})

const program = new ThreadedProgram()
let restore: (() => void) | undefined
let releaseHeld: (() => void) | undefined
afterEach(async () => {
  releaseHeld?.()
  releaseHeld = undefined
  await program.dispose()
  restore?.()
  restore = undefined
})
useGlobalWorkerRestore(afterEach)

function guest(start: Start, main: string): Promise<Uint8Array<ArrayBuffer>> {
  const setup = `${bytes(PATHS, PROGRAM_FILE)} ${placeRequest(start.executable)}`
  return threaded(`${setup}\n${main}`, THREAD, IMPORTS, declarations(start))
}

async function launch(
  start: Start,
  main: string,
  options: Parameters<typeof program.start>[1] = {},
  prepare?: (runtime: Runtime) => Promise<void>,
) {
  const workers = new ThreadImageWorkers()
  restore = workers.install()
  const child: PackageProgram = { path: PROGRAM, source: () => exits(CHILD_EXIT) }
  const runtime = await program.install(
    await guest(start, main),
    { filesystem: { storage: "memory" }, ...options },
    [child],
  )
  await prepare?.(runtime)
  return { workers, runtime, command: runtime.spawn("/bin/threaded", []) }
}

async function answers(workers: ThreadImageWorkers, command: ThreadedCommand) {
  const { exit } = await program.settled(command)
  const word = (slot: number) => workers.word(answer(slot))
  return {
    exit,
    unexpected: word(Answer.UNEXPECTED),
    mainPath: word(Answer.MAIN_PATH),
    threadPath: word(Answer.THREAD_PATH),
    finalStart: word(Answer.FINAL_START),
    finalExit: word(Answer.FINAL_EXIT),
  }
}

/** Wait for main's pause `number`. */
async function paused(workers: ThreadImageWorkers, number: number): Promise<void> {
  const deadline = performance.now() + HANG_MS / 2
  while (workers.memories.size !== 1 || workers.word(MAIN_READY) !== number) {
    if (performance.now() > deadline)
      throw new Error(`main never came to pause ${number}: ${workers.memories.size} memories`)
    await Bun.sleep(1)
  }
}

/** Files in `/bin` that fail to start, each for its own reason. */
async function addUnrunnable({ filesystem, programs }: Runtime): Promise<void> {
  const big = `(module (memory (export "memory") 1 65536) (func (export "_start")))`
  await filesystem.writeFile("/bin/plain", await exits(0), { mode: 0o644 })
  await filesystem.writeFile("/bin/damaged", (await exits(0)).subarray(0, -1), { mode: 0o755 })
  await filesystem.writeFile("/bin/big", await compileWat("big", big), { mode: 0o755 })
  const arrival = Promise.withResolvers<Uint8Array>()
  releaseHeld = () => void exits(0).then(arrival.resolve, arrival.reject)
  await programs.onDemand(
    defineProgramPackage({
      name: "held",
      programs: [{ path: HELD, source: () => arrival.promise }],
    }),
  )
}

/** The retained entries once two reads in a row agree: cleanup finishes after a start's answer. */
async function settledEntries(entries: () => Record<string, number>) {
  let last = entries()
  for (let turn = 0; turn < 200; turn++) {
    await Bun.sleep(SETTLE_MS)
    const next = entries()
    if (Bun.deepEquals(next, last)) return next
    last = next
  }
  return last
}

/** Collections that keep an entry per start, by how many they gained. */
function growth(before: Record<string, number>, after: Record<string, number>) {
  return Object.fromEntries(
    Object.entries(after)
      .map(([path, count]) => [path, count - (before[path] ?? 0)] as const)
      .filter(([path, gained]) => gained >= BATCH && path !== CONTEXT_TOMBSTONES),
  )
}

const EXITED: ProcessExit = { kind: ProcessExitKind.EXITED, code: 0, status: 0 }
const EXPECTED = {
  exit: EXITED,
  unexpected: 0,
  mainPath: SUCCESS,
  threadPath: SUCCESS,
  finalStart: SUCCESS,
  finalExit: CHILD_EXIT,
}
const missing: Start = { executable: MISSING, statuses: [ENOENT] }

const successful: Start = { executable: PROGRAM, statuses: [SUCCESS] }

const CROSSINGS: Readonly<Record<string, { start: Start; before?: string; after?: string }>> = {
  "failed starts": { start: missing },
  "failed starts beside a thread": { start: missing, before: START_THREAD, after: JOIN_THREAD },
  "successful starts": { start: successful },
}

for (const [name, { start, before = "", after = "" }] of Object.entries(CROSSINGS))
  test(
    `${name} leave their parent running however many lanes were used since it started`,
    async () => {
      const main = `${before} ${pause(1)} ${startMany(CROSSING_STARTS)} ${after} ${finalStart}`
      const { workers, command, runtime } = await launch(start, main)
      await paused(workers, 1)
      // Stand for the lanes of thousands of earlier starts: the next ones take the numbers a table
      // of 4,096 owner slots gave this running process.
      const lanes = new Int32Array(runtime.filesystem.createIdentity().allocator)
      Atomics.add(lanes, IdentityCounter.NEXT_LANE_ID, FORMER_OWNER_SLOTS - BATCH)
      workers.signal(RESUME, 1)
      expect(await answers(workers, command)).toEqual(EXPECTED)
    },
    HANG_MS,
  )

const boundedMemory = (budgetBytes = AMPLE_BUDGET_BYTES) =>
  declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: byteCount(budgetBytes),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })

/** The page's broker state, the owner service and the filesystem kernel, all in this realm. */
function inspectable(budgetBytes?: number) {
  const owners: InProcessOwnerWorker[] = []
  const kernels: KernelWorkerFake[] = []
  const brokers: BrowserProcessBroker[] = []
  const Kernel = kernelWorkerClass()
  const options = {
    sharedMemory: boundedMemory(budgetBytes),
    workers: {
      fs: runtimeKernelWorker(() => {
        const kernel = new Kernel()
        kernels.push(kernel)
        return kernel as unknown as Worker
      }),
      processOwner: () => {
        const owner = new InProcessOwnerWorker()
        owners.push(owner)
        return owner as unknown as Worker
      },
    },
    processHost: (host: BrowserProcessBrokerOptions) => {
      const broker = new BrowserProcessBroker(host)
      brokers.push(broker)
      return broker
    },
  }
  // The stand-in owner Worker logs every payload for its tests; its service is the owner itself.
  const entries = () =>
    retainedEntries(
      { broker: brokers[0]!, owner: owners[0]!.service, kernel: kernels[0]!.kernel },
      [owners[0]!],
    )
  return { options, entries }
}

const FAILING_PATHS: Readonly<Record<string, Start>> = {
  "a missing file": missing,
  "a file without execute permission": { executable: "/bin/plain", statuses: [EACCES] },
  "a file that is not a program": { executable: "/bin/damaged", statuses: [ENOEXEC] },
  "a program too big for memory": {
    executable: "/bin/big",
    statuses: [ENOMEM],
    budgetBytes: SMALL_BUDGET_BYTES,
  },
  "a start cancelled by a signal": { executable: HELD, statuses: [-ECANCELED], kill: true },
}
const LEAK_PATHS: Readonly<Record<string, Start>> = {
  ...FAILING_PATHS,
  "a successful start": successful,
}

/** What `count` counts gains, after a first round, over two more rounds of starts. */
async function gainedByStarts(
  start: Start,
  options: Parameters<typeof program.start>[1],
  count: (runtime: Runtime) => Record<string, number>,
): Promise<Record<string, number>> {
  const round = startMany(ROUND_STARTS)
  const main = `${round} ${pause(1)} ${round} ${round} ${pause(2)} ${finalStart}`
  const { workers, command, runtime } = await launch(start, main, options, addUnrunnable)
  await paused(workers, 1)
  const before = await settledEntries(() => count(runtime))
  workers.signal(RESUME, 1)
  await paused(workers, 2)
  expect(workers.word(answer(Answer.LAST_STATUS))).toBeOneOf(Array.from(start.statuses))
  expect(workers.word(answer(Answer.UNEXPECTED))).toBe(0)
  const gained = growth(before, await settledEntries(() => count(runtime)))
  workers.signal(RESUME, 2)
  expect(await answers(workers, command)).toEqual(EXPECTED)
  return gained
}

for (const [name, start] of Object.entries(LEAK_PATHS))
  test(
    `${name} leaves nothing behind`,
    async () => {
      const { options, entries } = inspectable(start.budgetBytes)
      expect(await gainedByStarts(start, options, entries)).toEqual({})
    },
    HANG_MS,
  )

// A parent may hold 4,096 startup receipts. The checks above cover that limit only if they see one.
test(
  "a startup receipt that its parent never releases is seen",
  async () => {
    const { options, entries } = inspectable()
    const gained = await gainedByStarts({ ...missing, keepReceipts: true }, options, entries)
    const paths = Object.keys(gained)
    expect(paths).toEqual([expect.stringContaining("spawnStartReceipts")])
    expect(gained[paths[0]!]).toBe(2 * ROUND_STARTS)
  },
  HANG_MS,
)

/** How many buffers and memories the page's ledger still holds, by what they are for. */
function heldCharges(runtime: Runtime): Record<string, number> {
  const held: Record<string, number> = {}
  for (const { label } of runtime.sharedMemory.snapshot().holders)
    held[label] = (held[label] ?? 0) + 1
  return held
}

// A program that did start keeps one 12-byte notification state charged until the page's shared
// relay Worker stops, so this holds for failed starts only.
for (const [name, start] of Object.entries(FAILING_PATHS))
  test(
    `${name} gives back its shared memory`,
    async () => {
      const options = { sharedMemory: boundedMemory(start.budgetBytes) }
      expect(await gainedByStarts(start, options, heldCharges)).toEqual({})
    },
    HANG_MS,
  )
