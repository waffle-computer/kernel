/** Programs that no compiler makes: their exports, tables, types and start functions are not what the kernel expects. */
import { SignalMode } from "../../../kernel/abi/wire.ts"
import {
  ASK,
  CLEAR,
  GROW,
  MAIN,
  PAGES,
  RESET,
  SIZE,
  SIZE_CALLS,
  START,
  THREAD,
} from "../../../kernel/worker/first-memory.ts"
import { FUNCREF, I32, Kind, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import {
  build,
  call,
  constant,
  DROP,
  EXTERNREF,
  type Func,
  I64,
  type Import,
  type Shape,
  wide,
} from "../worker/module.ts"
import { JOINED, joinedBy, joining, joins, threaded } from "../worker/threaded.ts"
import { type Attempt, Ends, FOLDER, PLAYGROUND, together } from "./attempt.ts"
import { ALL_CALLS, fileOf } from "./calls.ts"
import {
  bytesOf,
  CLAIM,
  CLOSE,
  EXIT,
  forever,
  load,
  MKFIFO,
  READ,
  SIGNAL,
  text,
  TIMER,
  when,
  WRITE,
  YIELD,
} from "./code.ts"

type Programs = Record<string, Uint8Array<ArrayBuffer>>
const F64 = 0x7c
const [REF_FUNC, F64_CONVERT_I32_S] = [0xd2, 0xb7]
const AT_ONCE = 8
/** Shares the programs out to attempts, each with several at the same time. */
function anyhow(what: string, programs: Readonly<Programs>, atOnce = AT_ONCE): Attempt[] {
  const all = Object.entries(programs)
  return Array.from({ length: Math.ceil(all.length / atOnce) }, (_, i) => {
    const some = all.slice(i * atOnce, (i + 1) * atOnce)
    return {
      name: `${what}, ${i + 1}`,
      programs: Object.fromEntries(some),
      script: together(some.map(([name]) => name)),
      ends: Ends.ANYHOW,
    }
  })
}

/** Everything that the kernel looks for in a program, or puts there. */
const NAMES: readonly string[] = [
  ASK,
  CLEAR,
  GROW,
  MAIN,
  PAGES,
  RESET,
  SIZE,
  SIZE_CALLS,
  START,
  THREAD,
  "__waffle_global_0",
  "__waffle_signal_dispatch",
  "wasi_thread_start",
  "__wafflify_state",
  "__wafflify_arena",
  "__wafflify_rewind",
  "__wafflify_rewind_thread",
  "__wafflify_get_i32",
  "__wafflify_set_i32",
  "__wafflify_copies",
]
const endless: Func = { results: [I32], code: forever().concat(constant(0)) }
/** Each has something of its own under a name of the kernel's: a function that never ends, a table or a memory. */
function named(isShared: boolean): Programs {
  const base = (more: Partial<Shape>): Uint8Array<ArrayBuffer> =>
    build({
      functions: [{ code: [], export: "_start" }, endless],
      table: 1,
      shared: isShared,
      ...more,
    })
  const kinds: Readonly<Record<string, readonly [Kind, number]>> = {
    function: [Kind.FUNCTION, 1],
    table: [Kind.TABLE, 0],
    memory: [Kind.MEMORY, 0],
  }
  return Object.fromEntries(
    NAMES.flatMap((name) =>
      Object.entries(kinds).map(([kind, [which, index]]) => [
        `${name}-${kind}`,
        base({ exports: [[name, which, index]] }),
      ]),
    ),
  )
}

/** The kernel enters a program at these places. Here each is a function of the kernel. */
function entered(at: string): Programs {
  return Object.fromEntries(
    ALL_CALLS.map((which) => {
      const isStart = at === "_start"
      const functions: Func[] = isStart ? [] : [{ code: raises(), export: "_start" }]
      const program = build({
        imports: [which, SIGNAL, TIMER],
        functions,
        exports: [[at, Kind.FUNCTION, 0]],
      })
      return [fileOf(which), program]
    }),
  )
}
const ALARM = 14
/** A signal comes in a millisecond, and the program computes until then. */
function raises(): number[] {
  const TIME = 64
  return constant(ALARM).concat(
    constant(SignalMode.HANDLE),
    call(1),
    DROP,
    constant(TIME + 24),
    constant(1000),
    [0x36, 2, 0],
    constant(0),
    constant(TIME),
    constant(0),
    call(2),
    DROP,
    forever(),
  )
}

/** How a program may say that a call looks, though it looks different. */
const TYPES: Readonly<Record<string, (called: Import) => Import>> = {
  "i64 for i32, and the other way": withParams((type) => (type === I64 ? I32 : I64)),
  "numbers with a fraction": withParams(() => F64),
  "nulls and functions": withParams((_, i) => (i % 2 === 0 ? EXTERNREF : FUNCREF)),
  "no arguments": (called) => ({ ...called, params: [] }),
  "twice as many": (called) => ({ ...called, params: called.params.concat(called.params, I32) }),
  "answers with a fraction": (called) => ({ ...called, results: [F64] }),
  "two answers": (called) => ({ ...called, results: [I32, I32] }),
  "a function as an answer": (called) => ({ ...called, results: [FUNCREF] }),
  "no answer": (called) => ({ ...called, results: [] }),
}
function withParams(change: (type: number, i: number) => number) {
  return (called: Import): Import => ({ ...called, params: called.params.map(change) })
}
const NUMBERS = [0, 1, 3, -1, 0x7fff_ffff, 1024]
function argument(type: number, number: number): number[] {
  if (type === EXTERNREF) return [Op.REF_NULL, EXTERNREF]
  if (type === FUNCREF) return [REF_FUNC, 1]
  if (type === F64) return [Op.F64_CONST, 0, 0, 0, 0, 0, 0, 0xf8, 0x7f]
  return type === I64 ? wide(BigInt(number)) : constant(number)
}
/** Calls with NaN, and with whole numbers as fractions. */
function typed(change: (called: Import) => Import): Programs {
  return Object.fromEntries(
    ALL_CALLS.map((which) => {
      const wrong = change(which)
      const converted = (type: number, number: number): number[] =>
        type === F64 && number > 1
          ? constant(number).concat(F64_CONVERT_I32_S)
          : argument(type, number)
      const code = NUMBERS.flatMap((_, round) =>
        wrong.params
          .flatMap((type, i) => converted(type, NUMBERS[(i + round) % NUMBERS.length]!))
          .concat(
            call(0),
            wrong.results.map(() => DROP),
          ),
      )
      const program = build({
        imports: [wrong],
        functions: [{ code, export: "_start" }],
        // A function that is used as a value has to be in a table or an export.
        exports: [["same", Kind.FUNCTION, 1]],
      })
      return [fileOf(which), program]
    }),
  )
}

/** The first function that is called has another type than the one that was asked for. */
const mistaken = (which: Import): Uint8Array<ArrayBuffer> =>
  build({
    imports: [which],
    functions: [{ code: constant(0).concat(Op.CALL_INDIRECT, 1, 0), export: "_start" }],
    table: 1,
    elements: [0],
  })
const inTable = (which: Import, args: readonly number[]): Uint8Array<ArrayBuffer> =>
  build({
    imports: [which, EXIT],
    functions: [
      {
        code: args.flatMap(constant).concat(constant(0), Op.CALL_INDIRECT, 0, 0, call(1)),
        export: "_start",
      },
    ],
    table: 1,
    elements: [0],
  })
const EBADF = 8

const [LIST, OUT, TIME, ROOM, INFO] = [16, 32, 64, 128, 160]
const readOne = constant(0).concat(constant(LIST), constant(1), constant(OUT), call(0), DROP)
const list = { at: LIST, bytes: bytesOf(ROOM, 1) }
const letter = load(constant(ROOM))
const SENDS_A = "{ sleep 0.1; printf A; }"
const A = "A".charCodeAt(0)
const HANDLED_AND_RESTARTS = 3
/** Not one of the shell's own. */
const NOTHING_TRIED = 77
/** Its start function waits for a byte, which `_start` then ends with. */
const readsAtStart = build({
  imports: [READ, EXIT],
  functions: [{ code: letter.concat(call(1)), export: "_start" }, { code: readOne }],
  start: 3,
  data: [list],
})
/**
 * The same while a timer makes the memory larger again and again. So the memory of the call is another one after the wait.
 * It writes something when it is about to wait.
 */
const growsMeanwhile = build({
  imports: [READ, EXIT, SIGNAL, TIMER, WRITE, CLAIM],
  functions: [
    {
      code: constant(1).concat(
        constant(LIST),
        constant(1),
        constant(OUT),
        call(4),
        DROP,
        constant(ALARM),
        constant(SignalMode.HANDLE),
        call(2),
        DROP,
        constant(0),
        constant(TIME),
        constant(0),
        call(3),
        DROP,
        readOne,
        // It must have grown, or nothing was tried.
        when(
          [Op.MEMORY_SIZE, 0].concat(constant(1), Op.I32_EQ),
          constant(NOTHING_TRIED).concat(call(1)),
        ),
        letter,
        call(1),
      ),
      export: "_start",
    },
    {
      code: constant(INFO).concat(
        call(5),
        DROP,
        when(
          [Op.MEMORY_SIZE, 0].concat(constant(64), Op.I32_LT_U),
          constant(1).concat(Op.MEMORY_GROW, 0, DROP),
        ),
        constant(HANDLED_AND_RESTARTS),
      ),
      results: [I32],
      export: "__waffle_signal_dispatch",
    },
  ],
  data: [list, { at: TIME, bytes: bytesOf(0, 0, 1000, 0, 0, 0, 1000, 0) }],
})
/** Sends the byte only when the program waits for it. */
const SENDS_LATE = "{ until [ -s begun ]; do cat /dev/null; done; sleep 0.1; printf A; }"
const SHARED_READ: Import = READ
/** The same with a thread that makes the memory larger. */
const threadGrows = threaded({
  imports: [EXIT, { ...EXIT, module: "wasi", name: "thread-spawn", results: [I32] }, SHARED_READ],
  main: constant(LIST).concat(
    constant(ROOM),
    [0x36, 2, 0],
    constant(LIST + 4),
    constant(1),
    [0x36, 2, 0],
    constant(1),
    call(1),
    DROP,
    constant(0),
    constant(LIST),
    constant(1),
    constant(OUT),
    call(2),
    DROP,
    letter,
    call(0),
  ),
  thread: [Op.LOOP, VOID].concat(constant(1), [Op.MEMORY_GROW, 0, DROP, Op.BR, 0, Op.END]),
})
const PIPE_PATH = text(`${PLAYGROUND}/pipe`)
/** It ends with what the call answers. */
const makesPipe = build({
  imports: [MKFIFO, EXIT],
  pages: 1,
  functions: [
    {
      export: "_start",
      code: constant(0).concat(
        constant(0),
        constant(PIPE_PATH.length),
        constant(0o644),
        call(0),
        call(1),
      ),
    },
  ],
  data: [{ at: 0, bytes: PIPE_PATH }],
})
const MANY = 40

const many = (count: number, one: string): string =>
  Array.from({ length: count }, () => one).join(" ")
const JOINS = `${FOLDER}/joins; echo $?;`
const SINGLE: readonly Attempt[] = [
  {
    name: "a call of the kernel through a table",
    programs: { a: inTable(CLOSE, [77]) },
    ends: [`a ${EBADF}`],
  },
  {
    name: "a named pipe that stays where the program has made it",
    programs: { a: makesPipe },
    script: `${FOLDER}/a; echo $?; [ -p ${PLAYGROUND}/pipe ]; echo "pipe $?"`,
    ends: ["0", "pipe 0"],
  },
  {
    name: "calls of the kernel through a table, with another type",
    programs: { a: mistaken(WRITE), b: mistaken(EXIT), c: mistaken(YIELD) },
    ends: Ends.FAULT,
  },
  {
    name: "a start function that waits for a byte",
    programs: { a: readsAtStart },
    script: `${SENDS_A} | ${FOLDER}/a; echo $?`,
    ends: [`${A}`],
  },
  {
    name: "a memory that grows while a call waits",
    programs: { a: growsMeanwhile },
    script: `cd ${PLAYGROUND}; : >begun; ${SENDS_LATE} | ${FOLDER}/a >begun; echo $?`,
    ends: [`${A}`],
  },
  {
    name: "a memory that a thread makes larger while a call waits",
    programs: { a: threadGrows },
    script: `${SENDS_A} | ${FOLDER}/a; echo $?`,
    ends: [`${A}`],
  },
  {
    name: `${MANY} programs with threads, one after the other`,
    programs: { joins },
    script: many(MANY, JOINS),
    ends: Array.from({ length: MANY }, () => `${JOINED}`),
  },
  {
    name: `${MANY} programs with threads at once, and one after those`,
    /*
     * With one thread each there is a place for all of them in the table of processes. When that is full, the shell can't fork
     * and gives up. Shared memories there are fewer, so some may be refused. The last one has all of them for itself.
     */
    programs: { a: joining(1) },
    script: `${many(MANY, `${FOLDER}/a 2>/dev/null &`)} wait; ${FOLDER}/a; echo $?`,
    ends: [`${joinedBy(1)}`],
  },
]
export const SHAPES: readonly Attempt[] = SINGLE.concat(
  anyhow("names of the kernel's", named(false)),
  anyhow("names of the kernel's, with threads", named(true)),
  anyhow("`_start` is a call of the kernel", entered("_start")),
  anyhow("its signal handler is a call of the kernel", entered("__waffle_signal_dispatch")),
  Object.entries(TYPES).flatMap(([name, change]) =>
    anyhow(`calls with ${name}`, typed(change), 16),
  ),
)
