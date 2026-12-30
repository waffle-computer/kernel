/**
 * Programs that do what an engine answers with a trap, at every place where a program can be. Addresses come from a global,
 * because an engine sees those that are written into the code, and never tries them.
 */
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { I32, Misc, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import {
  build,
  call,
  constant,
  DROP,
  type Func,
  global,
  type Shape,
  wide,
} from "../worker/module.ts"
import { threaded } from "../worker/threaded.ts"
import { type Attempt, Ends } from "./attempt.ts"
import { FLOAT_32, FLOAT_64, forever, KILL, load, SIGNAL, SPAWN_THREAD } from "./code.ts"

const PAGE = 65536
const USR1 = 10
const WHERE = [Op.GLOBAL_GET, 0]
/** Its first global is `where`. */
const at = (where: number, code: readonly number[], shape: Partial<Shape> = {}) => {
  const { functions = [], ...more } = shape
  const start: Func = { code, export: "_start" }
  return build({ functions: [start].concat(functions), globals: [global(where)], ...more })
}

/** Loads have the numbers from the one to the other, and stores those after them. */
const [FIRST_LOAD, LAST_LOAD] = [0x28, 0x35]
const NOTHING = constant(0)
const LONG_NOTHING = wide(0n)
/** What each store takes, in the order of their numbers. */
const STORED = [
  NOTHING,
  LONG_NOTHING,
  FLOAT_32,
  FLOAT_64,
  NOTHING,
  NOTHING,
  LONG_NOTHING,
  LONG_NOTHING,
  LONG_NOTHING,
]
const ANY_PLACE = 0
/** Every plain load and store, `more` bytes behind the address in the global. */
function moves(more: readonly number[]): Readonly<Record<string, readonly number[]>> {
  const loads = Array.from({ length: LAST_LOAD - FIRST_LOAD + 1 }, (_, i) => [
    `load-${i}`,
    WHERE.concat(FIRST_LOAD + i, ANY_PLACE, more, DROP),
  ])
  const stores = STORED.map((value, i) => [
    `store-${i}`,
    WHERE.concat(value, LAST_LOAD + 1 + i, ANY_PLACE, more),
  ])
  return Object.fromEntries(loads.concat(stores))
}
const NO_MORE = [0]
/** 4 GiB less one, the largest that an instruction can add. */
const MOST_MORE = [0xff, 0xff, 0xff, 0xff, 0x0f]
const FAR: Readonly<Record<string, readonly [where: number, more: readonly number[]]>> = {
  "at the end of its memory": [PAGE, NO_MORE],
  "2 GiB away": [-0x8000_0000, NO_MORE],
  "16 bytes before 4 GiB": [-16, NO_MORE],
  "at the last address": [-1, NO_MORE],
  "behind 4 GiB": [16, MOST_MORE],
  "8 GiB away": [-1, MOST_MORE],
}

const [TABLE_GET, DIVIDE, TRUNCATE] = [0x25, 0x6d, 0xaa]
const NAN = [Op.F64_CONST, 0, 0, 0, 0, 0, 0, 0xf8, 0x7f]
const LOWEST = -0x8000_0000
const table = { table: 1, elements: [0] }
const callEntry = WHERE.concat(Op.CALL_INDIRECT, 0, 0)
const OTHERS: Readonly<Record<string, Uint8Array<ArrayBuffer>>> = {
  "fill-over-the-end": at(
    PAGE - 1,
    WHERE.concat(NOTHING, constant(2), Op.MISC, Misc.MEMORY_FILL, 0),
  ),
  "fill-with-nothing-behind-the-end": at(
    PAGE + 1,
    WHERE.concat(NOTHING, NOTHING, Op.MISC, Misc.MEMORY_FILL, 0),
  ),
  "copy-from-far-away": at(
    -16,
    NOTHING.concat(WHERE, constant(16), Op.MISC, Misc.MEMORY_COPY, 0, 0),
  ),
  "copy-to-far-away": at(-16, WHERE.concat(NOTHING, constant(16), Op.MISC, Misc.MEMORY_COPY, 0, 0)),
  "data-over-the-end": at(
    PAGE - 1,
    WHERE.concat(NOTHING, constant(2), Op.MISC, Misc.MEMORY_INIT, 0, 0),
    { data: [{ bytes: new Uint8Array(2) }] },
  ),
  "more-data-than-there-is": at(
    3,
    NOTHING.concat(NOTHING, WHERE, Op.MISC, Misc.MEMORY_INIT, 0, 0),
    { data: [{ bytes: new Uint8Array(2) }] },
  ),
  "an-entry-that-is-not-there": at(1, WHERE.concat(TABLE_GET, 0, DROP), table),
  "a-call-of-an-entry-that-is-not-there": at(1, callEntry, table),
  "a-call-of-an-empty-entry": at(0, callEntry, { table: 1 }),
  "a-call-with-another-type": at(0, callEntry, {
    ...table,
    elements: [1],
    functions: [{ params: [I32], code: [] }],
  }),
  "a-division-by-nothing": at(0, constant(1).concat(WHERE, DIVIDE, DROP)),
  "a-number-too-large": at(-1, constant(LOWEST).concat(WHERE, DIVIDE, DROP)),
  "a-whole-number-of-no-number": at(0, NAN.concat(TRUNCATE, DROP)),
  unreachable: at(0, [Op.UNREACHABLE]),
  "a-call-of-itself": at(0, call(0)),
}

const far = load(WHERE).concat(DROP)
const FAR_GLOBAL = { globals: [global(-16)] }
/** The program has sent itself the signal, and then computes until it comes. */
const inHandler = build({
  ...FAR_GLOBAL,
  imports: [KILL, SIGNAL],
  functions: [
    {
      export: "_start",
      code: constant(USR1).concat(
        constant(SignalMode.HANDLE),
        call(1),
        DROP,
        constant(0),
        constant(USR1),
        call(0),
        DROP,
        forever(),
      ),
    },
    { export: "__waffle_signal_dispatch", results: [I32], code: far.concat(constant(1)) },
  ],
})
/** Only the thread, while the first one computes. */
const inThread = threaded({
  ...FAR_GLOBAL,
  imports: [SPAWN_THREAD],
  main: constant(1).concat(call(0), DROP, forever()),
  thread: far,
})
const grown = at(
  2 * PAGE,
  constant(1).concat([Op.MEMORY_GROW, 0, DROP], load([Op.GLOBAL_GET, 0]), DROP),
)
const PLACES: Readonly<Record<string, Uint8Array<ArrayBuffer>>> = {
  "start-function": at(-16, [], { functions: [{ code: far }], start: 1 }),
  "signal-handler": inHandler,
  thread: inThread,
  "first-thread": threaded({ ...FAR_GLOBAL, main: far, thread: [] }),
  "larger-memory": grown,
  "block-that-catches": at(-16, [Op.TRY_TABLE, VOID, 1, 2, 0].concat(far, Op.END)),
}

const faults = (name: string, programs: Attempt["programs"]): Attempt => ({
  name,
  programs,
  ends: Ends.FAULT,
})
export const FAULTS: readonly Attempt[] = Object.entries(FAR)
  .map(([name, [where, more]]) =>
    faults(
      `loads and stores ${name}`,
      Object.fromEntries(
        Object.entries(moves(more)).map(([move, code]) => [move, at(where, code)]),
      ),
    ),
  )
  .concat(
    faults("what else ends in a trap", OTHERS),
    faults("a load far away from everywhere", PLACES),
  )
