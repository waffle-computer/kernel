/** Handmade programs that ask for a child with `fork_call`. Nobody has rewritten them, as with one that a user brings. */
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { Errno, MAIN_THREAD, Signal } from "../../../kernel/tables/layout.ts"
import { I32, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { build, call, constant, DROP, type Import, type Shape } from "./module.ts"
import {
  add,
  BEGUN,
  EXIT,
  exit,
  LOOP_FOREVER,
  moves,
  read,
  SPAWN,
  spawnOrExit,
  threaded,
  waitUntil,
  wake,
  words,
} from "./threaded.ts"

const RUNTIME = "runtime_proc"
const FORK: Import = { module: RUNTIME, name: "fork_call", params: [I32], results: [I32] }
const WAIT: Import = {
  module: RUNTIME,
  name: "waitid",
  params: [I32, I32, I32, I32],
  results: [I32],
}
const SIGNAL: Import = { module: RUNTIME, name: "signal", params: [I32, I32], results: [I32] }
const IMPORTS = [EXIT, SPAWN, FORK, WAIT, moves("fd_write"), SIGNAL]
/** A program without shared memory can't ask for a thread. In that place it has another call, which it never makes. */
const WITHOUT_THREADS = IMPORTS.with(1, moves("fd_read"))
const [SPAWNS, FORKS, WAITS, WRITES, SIGNALS] = [call(1), call(2), call(3), call(4), call(5)]
const [I32_LE_S, I32_MUL] = [0x4c, 0x6c]

/** What the first child is given, and the child of a child. The first one has a number there. */
const [VALUE, OTHER_VALUE] = [16, 20]
const GIVEN = 5
/** Where the answer of `waitid` goes, and the status in it. */
const [ENDED, STATUS] = [24, 32]
const [BY_PID, WHEN_EXITED] = [1, 4]
const [LIST, MOVED, LETTER, OWN] = [64, 72, 76, 84]
const [NUMBER, ARGUMENT, PID] = [[Op.LOCAL_GET, 0], [Op.LOCAL_GET, 1], 0]

/** Whoever gets no child ends with the errno. */
const forkOrExit = (argument: number): number[] =>
  constant(argument).concat(
    FORKS,
    [Op.LOCAL_TEE, PID],
    constant(0),
    [I32_LE_S, Op.IF, VOID],
    exit(constant(0).concat([Op.LOCAL_GET, PID], Op.I32_SUB)),
    Op.END,
  )
const waitForIt = constant(BY_PID).concat(
  [Op.LOCAL_GET, PID],
  constant(WHEN_EXITED),
  constant(ENDED),
  WAITS,
  DROP,
)
const status = read(STATUS)
const print = (letter: string): number[] =>
  constant(LETTER).concat(
    constant(letter.charCodeAt(0)),
    [0x36, 2, 0],
    [1, LIST, 1, MOVED].flatMap(constant),
    WRITES,
    DROP,
  )

interface Forks extends Partial<Shape> {
  /** What the child does. It has its number in local 0, and what it was given in local 1. */
  readonly child: readonly number[]
  readonly before?: readonly number[]
  /** What the parent does at once when it goes on. */
  readonly next?: readonly number[]
  /** What the parent does once its child has ended. */
  readonly after?: readonly number[]
  /** What a thread does that is not the first one of its process. */
  readonly sibling?: readonly number[]
}
const forks = ({
  child,
  before = [],
  next = [],
  after = exit(status),
  sibling = [],
  ...more
}: Forks): Uint8Array<ArrayBuffer> =>
  threaded({
    imports: IMPORTS,
    main: before.concat(forkOrExit(VALUE), next, waitForIt, after),
    thread: NUMBER.concat(
      constant(MAIN_THREAD),
      [Op.I32_EQ, Op.IF, VOID],
      child,
      Op.ELSE,
      sibling,
      Op.END,
    ),
    data: [
      { at: VALUE, bytes: words(GIVEN) },
      { at: LIST, bytes: words(LETTER, 1) },
    ],
    ...more,
  })

const itsValue = ARGUMENT.concat([Op.ATOMIC, 0x10, 2, 0])
/** Its child adds one to what it was given and ends with that. The parent answers ten times that, and what it has there itself. */
const APART = {
  child: add(VALUE, constant(1)).concat(exit(itsValue)),
  after: exit(status.concat(constant(10), I32_MUL, read(VALUE), Op.I32_ADD)),
}
export const keepsApart = forks(APART)
/** The same with a memory that no threads can share. */
export const keepsApartAlone = forks({ ...APART, imports: WITHOUT_THREADS, shared: false })
export const KEPT_APART = 10 * (GIVEN + 1) + GIVEN
/** Its child ends in this way. */
export const childThat = (child: readonly number[]): Uint8Array<ArrayBuffer> => forks({ child })
export const [RETURNS, TRAPS] = [[], [Op.UNREACHABLE]]
/** Its child asks for a thread and answers the errno. */
export const childWithThread = forks({
  child: exit(constant(0).concat(constant(1), SPAWNS, Op.I32_SUB)),
})
/** Its child has a child too, which ends with what it was given. The one between adds 1. */
export const childWithChild = forks({
  child: ARGUMENT.concat(
    constant(OTHER_VALUE),
    [Op.I32_EQ, Op.IF, VOID],
    exit(ARGUMENT),
    Op.END,
    forkOrExit(OTHER_VALUE),
    waitForIt,
    exit(status.concat(constant(1), Op.I32_ADD)),
  ),
})
export const WITH_CHILD = OTHER_VALUE + 1

/** Stores `value` at `at` and asks for a child at once. Its status is what that finds there. */
export const storesAndForks = (
  at: number,
  value: number,
  more: Partial<Shape>,
): Uint8Array<ArrayBuffer> =>
  forks({
    ...more,
    before: constant(at).concat(constant(value), [0x36, 2, 0]),
    child: exit(read(at)),
  })

const signal = (number: number, mode: SignalMode): number[] =>
  constant(number).concat(constant(mode), SIGNALS)
const enterCritical = signal(0, SignalMode.CRITICAL_ENTER).concat(DROP)
/** The handled signal that has come since, or 0. */
const claimed = signal(0, SignalMode.CRITICAL_EXIT).concat(DROP, signal(0, SignalMode.DEFAULT))
/** Signals wait during its call, as libc has it. Its child ends with the one that it gets. It ends with ten times that, and its own. */
export const claimsSignals = forks({
  before: signal(Signal.HUP, SignalMode.HANDLE).concat(DROP, enterCritical),
  child: exit(claimed),
  // Or the signal would cut its wait short.
  next: add(OWN, claimed),
  after: exit(status.concat(constant(10), I32_MUL, read(OWN), Op.I32_ADD)),
})
/** The same, and a signal that comes in its call ends it. */
export const endsBySignal = forks({ before: enterCritical, child: exit(constant(0)) })

const besideOne = {
  before: spawnOrExit(1).concat(waitUntil(BEGUN, 1, PID)),
  sibling: add(BEGUN, constant(1)).concat(wake(BEGUN), LOOP_FOREVER),
}
/** Where `speaksBesideThread` has a 1 as soon as it has gone on after its fork. */
export const WENT_ON = 80
/** The child says `c` and its parent says `p` afterwards, while a thread of the parent computes and never asks the kernel for anything. */
export const speaksBesideThread = forks({
  ...besideOne,
  child: print("c").concat(exit(constant(0))),
  next: add(WENT_ON, constant(1)),
  after: print("p").concat(exit(status)),
})
/** A second thread asks first. It is refused and writes its errno to `WENT_ON`. The child of the first one ends with what it finds there. */
export const refusedBesideCopy = forks({
  before: besideOne.before,
  sibling: add(BEGUN, constant(1)).concat(
    wake(BEGUN),
    constant(VALUE),
    FORKS,
    [Op.LOCAL_SET, PID],
    add(WENT_ON, constant(0).concat([Op.LOCAL_GET, PID], Op.I32_SUB)),
    wake(WENT_ON),
  ),
  child: exit(read(WENT_ON)),
  after: waitUntil(WENT_ON, Errno.NOMEM, PID).concat(exit(status)),
})
/** The entrance for threads is missing. */
export const withoutEntrance = build({
  imports: WITHOUT_THREADS,
  functions: [{ locals: [I32], code: forkOrExit(VALUE), export: "_start" }],
})
