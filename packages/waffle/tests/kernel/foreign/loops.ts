/** Every way we know to run without an end. A program that computes is stopped by the checks that the kernel adds to it. */
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { MOST_ENTRIES } from "../../../kernel/worker/long-work.ts"
import { FUNCREF, I32, Misc, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { GREEDY, HOG_PROGRAMS } from "../worker/hog-programs.ts"
import { build, call, constant, DROP, type Func, type Shape, wide } from "../worker/module.ts"
import { computes, fills, startsForever, threaded } from "../worker/threaded.ts"
import { type Attempt, Ends } from "./attempt.ts"
import {
  bytesOf,
  EXIT,
  forever,
  KILL,
  load,
  MASKED_POLL,
  PIPE,
  POLL,
  READ,
  SIGNAL,
  SIGNAL_MASK,
  when,
  YIELD,
} from "./code.ts"

const MIB = 1 << 20
const PAGES_PER_MIB = 16
const USR1 = 10
/** So deep a tree of calls has more leaves than anybody can visit. */
const DEEP = 60
const [START, OTHER] = [0, 1]
const [ENDS, LIST, OUT, CLOCK, ROOM, ALL_SIGNALS, SHORT_CLOCK] = [0, 16, 32, 64, 128, 160, 192]
const CLOCK_BYTES = 48
const MS = 1_000_000
const FOR_AGES = 0x3fff_ffff
/** What `poll_oneoff` takes for a time in nanoseconds, of which these are the two halves. By default it is about a hundred years. */
const clock = (low = 0, high = FOR_AGES): Uint8Array =>
  bytesOf(0, 0, 0, 0, 1, 0, low, high, 0, 0, 0, 0)

const starts = (code: readonly number[], shape: Partial<Shape> = {}): Uint8Array<ArrayBuffer> => {
  const { functions = [], ...more } = shape
  const start: Func = { code, export: "_start" }
  return build({ functions: [start].concat(functions), ...more })
}
/** Calls entry 0 of the table with the type of the function `OTHER`. */
const indirect = (op: Op): number[] => constant(0).concat(op, OTHER, 0)
/** Calls itself twice unless its number is 0. There is no loop anywhere. */
const twice = (again: readonly number[]) => {
  const next = [Op.LOCAL_GET, 0].concat(constant(1), Op.I32_SUB, again)
  return { params: [I32], results: [], code: when([Op.LOCAL_GET, 0], next.concat(next)) }
}
interface Handler {
  readonly code?: readonly number[]
  readonly more?: readonly Func[]
  /** What it tells the kernel. By default that it has run a handler. */
  readonly says?: number
  /** What the program does once it has sent itself the signal. */
  readonly afterwards?: readonly number[]
}
const HANDLES = [KILL, SIGNAL, POLL, SIGNAL_MASK, MASKED_POLL, EXIT]
const [KILLS, SIGNALS, POLLS, MASKS, POLLS_MASKED, EXITS] = [0, 1, 2, 3, 4, 5]
/** In a program of `handles`, the first function after its own. */
const HELPER = HANDLES.length + 2
/** A program that sends itself a signal. Its handler never takes that, so it is there for good. */
function handles({
  code = [],
  more = [],
  says = 1,
  afterwards = [],
}: Handler): Uint8Array<ArrayBuffer> {
  const start: Func = {
    export: "_start",
    code: constant(USR1).concat(
      constant(SignalMode.HANDLE),
      call(SIGNALS),
      DROP,
      constant(0),
      constant(USR1),
      call(KILLS),
      DROP,
      afterwards,
    ),
  }
  const handler: Func = {
    export: "__waffle_signal_dispatch",
    results: [I32],
    code: code.concat(constant(says)),
  }
  return build({
    imports: HANDLES,
    functions: [start, handler].concat(more),
    data: [
      { at: CLOCK, bytes: clock() },
      { at: ALL_SIGNALS, bytes: bytesOf(-1, -1) },
      { at: SHORT_CLOCK, bytes: clock(MS, 0) },
    ],
  })
}

const [BLOCK, UNBLOCK] = [0, 1]
/** In a program of `handles`: blocks all signals, or none. */
const masks = (how: number): number[] =>
  constant(how).concat(constant(ALL_SIGNALS), constant(0), call(MASKS), DROP)

/** In a program of `threaded`, the first function after its own. */
const MORE = 5
const COMPUTING: Readonly<Record<string, Uint8Array<ArrayBuffer>>> = {
  "a loop": starts(forever()),
  "a loop with a condition": starts([Op.LOOP, VOID].concat(constant(1), Op.BR_IF, 0, Op.END)),
  "a loop through a branch table": starts(
    [Op.LOOP, VOID].concat(constant(7), Op.BR_TABLE, 1, 0, 0, 0, Op.END),
  ),
  "a loop in a block that catches": starts(
    [Op.LOOP, VOID, Op.TRY_TABLE, VOID, 0].concat(Op.BR, 1, Op.END, Op.END),
  ),
  "a function that ends in a call of itself": starts(call(OTHER), {
    functions: [{ code: [Op.RETURN_CALL, OTHER] }],
  }),
  "two functions that end in a call of each other": starts(call(1), {
    functions: [{ code: [Op.RETURN_CALL, 2] }, { code: [Op.RETURN_CALL, 1] }],
  }),
  "the same through a table": starts(call(OTHER), {
    functions: [{ code: indirect(Op.RETURN_CALL_INDIRECT) }],
    table: 1,
    elements: [OTHER],
  }),
  "a tree of calls": starts(constant(DEEP).concat(call(OTHER)), {
    functions: [twice(call(OTHER))],
  }),
  "a tree of calls through a table": starts(constant(DEEP).concat(call(OTHER)), {
    functions: [twice(indirect(Op.CALL_INDIRECT))],
    table: 1,
    elements: [OTHER],
  }),
  "its start function": starts([], { functions: [{ code: forever() }], start: OTHER }),
  "a tree of calls in its start function": starts([], {
    functions: [{ code: constant(DEEP).concat(call(2)) }, twice(call(2))],
    start: OTHER,
  }),
  "a start function that is `_start`": starts(forever(), { start: START }),
  "its signal handler": handles({ code: forever() }),
  "a tree of calls in its signal handler": handles({
    code: constant(DEEP).concat(call(HELPER)),
    more: [twice(call(HELPER))],
  }),
  "a signal handler that says it did nothing": handles({ says: 0, afterwards: forever() }),
  "a signal handler that did nothing and says it did": handles({}),
  "a signal handler that did nothing, before a call that holds its signal back": handles({
    says: 0,
    afterwards: forever(masks(BLOCK).concat(masks(UNBLOCK))),
  }),
  "two threads": computes(),
  "two threads with trees of calls": computes(constant(DEEP).concat(call(MORE)), {
    more: [twice(call(MORE))],
  }),
  "its start function, with threads": startsForever,
  "calls that do nothing": starts(forever(call(0).concat(DROP)), { imports: [YIELD] }),
}

/** One instruction or one call that takes long, again and again. */
const MOVING = [
  "a loop of 100,000 divisions",
  "calls with 10,000 locals",
  "fills of 4 KiB",
  "fills of 1 MiB",
  "table fills",
  "random bytes, 256 MiB",
  "polls of 1,024 things",
]
const moving = Object.fromEntries(
  MOVING.map((name) => [name, HOG_PROGRAMS[name]!.program!] as const),
)

/** `poll` is the number of that import. */
function sleeps(poll: number): number[] {
  return constant(CLOCK).concat(
    constant(CLOCK + CLOCK_BYTES),
    constant(1),
    constant(OUT),
    call(poll),
    DROP,
  )
}
const WAIT32 = [Op.ATOMIC, 0x01, 2, 0]
/** Until the word at 0 changes, which nobody does. */
const waits = constant(0).concat(constant(0), wide(-1n), WAIT32, DROP)
const WAITING: Readonly<Record<string, Uint8Array<ArrayBuffer>>> = {
  "two threads that wait for each other": computes(waits),
  "a pipe into which only it could write": starts(
    constant(ENDS).concat(
      constant(0),
      call(0),
      DROP,
      load(constant(ENDS)),
      constant(LIST),
      constant(1),
      constant(OUT),
      call(1),
      DROP,
    ),
    { imports: [PIPE, READ], data: [{ at: LIST, bytes: bytesOf(ROOM, 1) }] },
  ),
  "a clock that takes a hundred years": starts(sleeps(0), {
    imports: [POLL],
    data: [{ at: CLOCK, bytes: clock() }],
  }),
  "the same with a signal that its handler leaves there": handles({
    says: 0,
    afterwards: sleeps(POLLS),
  }),
}

/** Its handler leaves the signal there, and then a call holds it back, before which the kernel asks for that handler. */
const HOLDING: Readonly<Record<string, readonly number[]>> = {
  blocks: masks(BLOCK),
  "enters-a-section": constant(0).concat(constant(SignalMode.CRITICAL_ENTER), call(SIGNALS), DROP),
  polls: constant(SHORT_CLOCK).concat(
    constant(SHORT_CLOCK + CLOCK_BYTES),
    constant(1),
    constant(OUT),
    constant(ALL_SIGNALS),
    call(POLLS_MASKED),
    DROP,
  ),
  exits: constant(0).concat(call(EXITS)),
}
const holdsBack: Attempt = {
  name: "holds back a signal that its handler leaves there",
  programs: Object.fromEntries(
    Object.entries(HOLDING).map(([name, afterwards]) => [name, handles({ says: 0, afterwards })]),
  ),
  ends: Object.keys(HOLDING).map((name) => `${name} 0`),
}

const GROWN_ENTRIES = 1000
const REF_NULL_FUNC = [Op.REF_NULL, FUNCREF]
const WRITTEN = "memory that it writes to"
/** Asks for more of something until it gets no more, and goes on asking. */
const ASKING: Readonly<Record<string, Uint8Array<ArrayBuffer>>> = {
  memory: GREEDY,
  [WRITTEN]: starts(
    forever(
      constant(PAGES_PER_MIB).concat(
        [Op.MEMORY_GROW, 0, DROP, Op.MEMORY_SIZE, 0],
        constant(16),
        [Op.I32_SHL],
        constant(MIB),
        [Op.I32_SUB],
        constant(1),
        constant(MIB),
        [Op.MISC, Misc.MEMORY_FILL, 0],
      ),
    ),
    { pages: PAGES_PER_MIB },
  ),
  "a larger table": starts(
    forever(REF_NULL_FUNC.concat(constant(GROWN_ENTRIES), Op.MISC, Misc.TABLE_GROW, 0, DROP)),
    { table: MOST_ENTRIES / 2 },
  ),
  "threads that wait": threadsForever(waits),
  "threads that compute": threadsForever(forever()),
}
function threadsForever(code: readonly number[]): Uint8Array<ArrayBuffer> {
  return threaded({ main: forever(constant(1).concat(call(1), DROP)), thread: code })
}

const endless = (
  what: string,
  programs: Readonly<Record<string, Uint8Array<ArrayBuffer>>>,
): Attempt[] =>
  Object.entries(programs).map(([name, bytes]) => ({
    name: `${what}: ${name}`,
    programs: { a: bytes },
    script: "/foreign/a",
    ends: Ends.NEVER,
    isLarge: name === WRITTEN,
  }))
/** Each lets the other one run at once, in the middle of the Worker's turn. */
const TAKING_TURNS: readonly Attempt[] = Object.entries({
  "say they did nothing": handles({ says: 0, afterwards: forever() }),
  "did nothing and say they did": handles({}),
}).map(([what, bytes]) => ({
  name: `two programs whose signal handlers ${what}`,
  programs: { a: bytes, b: bytes },
  script: "/foreign/a & /foreign/b",
  ends: Ends.NEVER,
}))
/** Nobody waits for it any more, and it keeps the script's output open. */
const leftAlone: Attempt = {
  name: "computes for ever: a program whose shell has ended",
  programs: { a: starts(forever()) },
  script: "/foreign/a &",
  ends: Ends.NEVER,
}
export const LOOPS: readonly Attempt[] = endless("computes for ever", COMPUTING).concat(
  leftAlone,
  endless("moves bytes for ever", moving),
  endless("waits for ever", WAITING),
  endless("asks for ever", ASKING),
  endless("fills the memory of its threads", { "64 MiB": fills(64 * PAGES_PER_MIB) }),
  TAKING_TURNS,
  holdsBack,
)
