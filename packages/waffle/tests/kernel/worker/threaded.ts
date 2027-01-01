/** Handmade programs with threads, as a user could bring them. Each one's threads begin in `wasi_thread_start`. */
import { I32, Misc, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import {
  build,
  call,
  constant,
  DROP,
  type Func,
  I64,
  type Import,
  type Shape,
  wide,
} from "./module.ts"
import { SLEEP, sleepFor, timeOf } from "./sleep.ts"

const WASI = "wasi_snapshot_preview1"
export const EXIT: Import = { module: WASI, name: "proc_exit", params: [I32], results: [] }
export const SPAWN: Import = { module: "wasi", name: "thread-spawn", params: [I32], results: [I32] }
const [EXITS, SPAWNS] = [call(0), call(1)]

const WORD = [2, 0]
const [NOTIFY, WAIT, LOAD, ADD] = [0x00, 0x01, 0x10, 0x1e]
const atomic = (op: number): number[] => [Op.ATOMIC, op].concat(WORD)
/** Where the threads meet: how many have begun, how many are done, and the sum of what they were given. */
export const [BEGUN, DONE, SUM] = [0, 4, 8]
const THREADS = 3
const ALL = -1
const FOREVER = wide(-1n)
export const LOOP_FOREVER = [Op.LOOP, VOID, Op.BR, 0, Op.END]

export const add = (at: number, value: readonly number[]): number[] =>
  constant(at).concat(value, atomic(ADD), DROP)
export const wake = (at: number): number[] =>
  constant(at).concat(constant(ALL), atomic(NOTIFY), DROP)
export const read = (at: number): number[] => constant(at).concat(atomic(LOAD))
/** Until the word at `at` is `wanted`. Its value goes into the local with this number. */
export const waitUntil = (at: number, wanted: number, local: number): number[] =>
  [Op.LOOP, VOID].concat(
    read(at),
    Op.LOCAL_TEE,
    local,
    constant(wanted),
    Op.I32_NE,
    Op.IF,
    VOID,
    constant(at),
    [Op.LOCAL_GET, local],
    FOREVER,
    atomic(WAIT),
    DROP,
    [Op.BR, 1],
    Op.END,
    Op.END,
  )
const spawn = (argument: number): number[] => constant(argument).concat(SPAWNS)
export const exit = (status: readonly number[]): number[] => status.concat(EXITS)

interface Threaded extends Partial<Shape> {
  /** What the first thread does. It has one local of its own. */
  readonly main: readonly number[]
  /** What the others do. Local 1 is what they were given. */
  readonly thread: readonly number[]
  /** What the start function does. Without it there is none. */
  readonly first?: readonly number[]
  readonly more?: readonly Func[]
}
export const threaded = ({
  main,
  thread,
  first,
  more = [],
  imports = [EXIT, SPAWN],
  ...shape
}: Threaded): Uint8Array<ArrayBuffer> =>
  build({
    shared: true,
    pages: 1,
    imports,
    functions: [
      { locals: [I32], code: main, export: "_start" } as Func,
      { params: [I32, I32], results: [], code: thread, export: "wasi_thread_start" },
      { code: first ?? [] },
    ].concat(more as never),
    ...(first && { start: imports.length + 2 }),
    ...shape,
  })

const given = [Op.LOCAL_GET, 1]
const isDone = add(DONE, constant(1)).concat(wake(DONE))
const I32_LT_S = 0x48
/** The status of a program that could not start a thread. */
export const NO_THREAD = 1
export const spawnOrExit = (argument: number): number[] =>
  spawn(argument).concat(constant(0), [I32_LT_S, Op.IF, VOID], exit(constant(NO_THREAD)), Op.END)
/** The threads are given 1, 2 and so on. The status is the sum of those, and ten for every start function that has run. */
export const joining = (threads: number): Uint8Array<ArrayBuffer> =>
  threaded({
    first: add(SUM, constant(10)),
    main: Array.from({ length: threads }, (_, i) => spawnOrExit(i + 1))
      .flat()
      .concat(waitUntil(DONE, threads, 0), exit(read(SUM))),
    thread: add(SUM, given).concat(isDone),
  })
/** The same without a start function. It first grows by `pages`, and the threads meet there, `at` an address. */
export const joiningAt = (
  at: number,
  pages: number,
  threads: number,
  more: Partial<Shape>,
): Uint8Array<ArrayBuffer> =>
  threaded({
    ...more,
    main: constant(pages).concat(
      Op.MEMORY_GROW,
      0,
      DROP,
      Array.from({ length: threads }, (_, i) => spawnOrExit(i + 1)).flat(),
      waitUntil(at + DONE, threads, 0),
      exit(read(at + SUM)),
    ),
    thread: add(at + SUM, given).concat(add(at + DONE, constant(1)), wake(at + DONE)),
  })
export const joinedBy = (threads: number): number =>
  (threads * (threads + 1)) / 2 + 10 * (1 + threads)
export const joins = joining(THREADS)
export const JOINED = joinedBy(THREADS)
/** Each thread waits until all have begun, so all of them are there at the same time. */
export const meeting = (threads: number, more: Partial<Shape> = {}): Uint8Array<ArrayBuffer> =>
  threaded({
    main: Array.from({ length: threads }, () => spawnOrExit(1))
      .flat()
      .concat(waitUntil(BEGUN, threads, 0), exit(constant(0))),
    thread: add(BEGUN, constant(1)).concat(wake(BEGUN), waitUntil(BEGUN, threads, 0)),
    ...more,
  })
const NAP = 64
const NAP_NS = 20_000_000
const nap = sleepFor(NAP, 2)
/**
 * Each thread sleeps once, and the first one until all have begun. It waits only in calls, so nobody has to rewrite it: it can be a
 * program of the system.
 */
export const napping = (threads: number): Uint8Array<ArrayBuffer> =>
  threaded({
    imports: [EXIT, SPAWN, SLEEP],
    main: Array.from({ length: threads }, () => spawnOrExit(1))
      .flat()
      .concat(
        [Op.LOOP, VOID],
        read(BEGUN),
        constant(threads),
        [Op.I32_NE, Op.IF, VOID],
        nap,
        [Op.BR, 1, Op.END, Op.END],
        exit(constant(0)),
      ),
    thread: add(BEGUN, constant(1)).concat(nap),
    data: [{ at: NAP, bytes: timeOf(0n, NAP_NS) }],
  })
/** Ends while its second thread computes. */
export const leaves = (
  status: number,
  code: readonly number[] = LOOP_FOREVER,
): Uint8Array<ArrayBuffer> =>
  threaded({
    main: spawn(1).concat(DROP, waitUntil(BEGUN, 1, 0), exit(constant(status))),
    thread: add(BEGUN, constant(1)).concat(wake(BEGUN), code),
  })
/** Both threads compute until somebody ends them. */
export const computes = (
  code: readonly number[] = LOOP_FOREVER,
  more: Partial<Threaded> = {},
): Uint8Array<ArrayBuffer> => threaded({ main: spawn(1).concat(DROP, code), thread: code, ...more })
/** Where it has a record that names a program and no arguments, for `exec`. */
const [RECORD, STRINGS, NAME] = [64, 96, 128]
const EXEC: Import = {
  module: "runtime_proc",
  name: "exec",
  params: [I32, I32],
  results: [I32],
}
/** Goes on as another program while its second thread waits. */
export const execsBesideThread = (name: string): Uint8Array<ArrayBuffer> => {
  const record = words(NAME, STRINGS, STRINGS + 8)
  return threaded({
    imports: [EXIT, SPAWN, EXEC],
    main: spawnOrExit(1).concat(
      waitUntil(BEGUN, 1, 0),
      constant(RECORD),
      constant(record.byteLength),
      call(2),
      EXITS,
    ),
    thread: add(BEGUN, constant(1)).concat(wake(BEGUN), waitUntil(DONE, 1, 0)),
    data: [
      { at: RECORD, bytes: record },
      { at: STRINGS, bytes: words(NAME) },
      { at: NAME, bytes: new TextEncoder().encode(`${name}\0`) },
    ],
  })
}
/** The start function never comes back. */
export const startsForever = threaded({ first: LOOP_FOREVER, main: [], thread: [] })
/** Only the start function of the second thread never does. */
export const threadStartsForever = threaded({
  first: add(BEGUN, constant(1)).concat(
    read(BEGUN),
    constant(2),
    Op.I32_EQ,
    Op.IF,
    VOID,
    wake(BEGUN),
    LOOP_FOREVER,
    Op.END,
  ),
  main: spawn(1).concat(DROP, waitUntil(BEGUN, 2, 0), exit(constant(9))),
  thread: [],
})
/** Has a function where the kernel puts one of its own. The kernel would call it while no program runs. */
export const takesName = threaded({
  main: exit(constant(0)),
  thread: [],
  more: [{ code: LOOP_FOREVER, export: "__waffle_start" }],
})
/** Fills nearly all of its memory again and again, in both threads. */
export const fills = (pages: number): Uint8Array<ArrayBuffer> =>
  computes(
    [Op.LOOP, VOID].concat(
      constant(64),
      constant(1),
      constant((pages << 16) - 64),
      Op.MISC,
      Misc.MEMORY_FILL,
      0,
      Op.BR,
      0,
      Op.END,
    ),
    { pages },
  )
export const moves = (name: string): Import => ({
  module: WASI,
  name,
  params: [I32, I32, I32, I32],
  results: [I32],
})
export const words = (...values: readonly number[]): Uint8Array =>
  new Uint8Array(Uint32Array.from(values).buffer)
const [LIST, MOVED, LETTER] = [16, 24, 32]
const NEWLINE = 10
/** Prints an empty line, waits for a byte, and then starts a thread. Its status is `NO_THREAD` when it could not. */
export const spawnsLater = threaded({
  imports: [EXIT, SPAWN, moves("fd_read"), moves("fd_write")],
  main: [3, 2]
    .flatMap((moving, fd) => [1 - fd, LIST, 1, MOVED].flatMap(constant).concat(call(moving), DROP))
    .concat(spawnOrExit(1), exit(constant(0))),
  thread: [],
  data: [
    { at: LIST, bytes: words(LETTER, 1) },
    { at: LETTER, bytes: words(NEWLINE) },
  ],
})
/** Prints a line that the engine has put into its memory, and then writes over all that is there. */
export const printsOnce = threaded({
  imports: [EXIT, SPAWN, moves("fd_write")],
  main: [1, LIST, 1, MOVED]
    .flatMap(constant)
    .concat(call(2), DROP, constant(0), constant(1), constant(1 << 16))
    .concat(Op.MISC, Misc.MEMORY_FILL, 0, exit(constant(0))),
  thread: [],
  data: [
    { at: LIST, bytes: words(LETTER, 2) },
    { at: LETTER, bytes: Uint8Array.of(97, NEWLINE) },
  ],
})
const [STORE, EXTEND] = [0x36, 0xad]
const FAR = 5 << 16
/** What `reads` finds if somebody has left it there. */
export const LEFT = 77
/** Has one page, and writes far behind its end. */
export const writesFar = (more: Partial<Shape> = {}): Uint8Array<ArrayBuffer> =>
  threaded({
    main: constant(FAR).concat(constant(LEFT), STORE, WORD, exit(constant(0))),
    thread: [],
    ...more,
  })
/** Has more pages. Its status is what it finds there. */
export const readsFar = (more: Partial<Shape> = {}): Uint8Array<ArrayBuffer> =>
  threaded({ main: exit(read(FAR)), thread: [], pages: 10, ...more })
const EXECS: Import = {
  module: "runtime_proc",
  name: "exec",
  params: [I32, I32],
  results: [I32],
}
const goOn = constant(64).concat(constant(12), call(2), DROP, exit(constant(NO_THREAD)))
/** What `goOn` needs in the memory. */
const requestFor = (path: string): NonNullable<Shape["data"]> => [
  { at: 64, bytes: words(128, 96, 104) },
  { at: 96, bytes: words(128, 0, 0) },
  { at: 128, bytes: new TextEncoder().encode(`${path}\0`) },
]
/** Goes on as the program at `path`. */
export const goesOnAs = (path: string, more: Partial<Shape> = {}): Uint8Array<ArrayBuffer> =>
  threaded({
    ...more,
    imports: [EXIT, SPAWN, EXECS],
    main: goOn,
    thread: [],
    data: requestFor(path),
  })
/** The same once its second thread has begun, which then waits for good. */
export const goesOnBeside = (path: string): Uint8Array<ArrayBuffer> =>
  threaded({
    imports: [EXIT, SPAWN, EXECS],
    main: spawnOrExit(1).concat(waitUntil(BEGUN, 1, 0), goOn),
    thread: add(BEGUN, constant(1)).concat(wake(BEGUN), waitUntil(SUM, 1, 0)),
    data: requestFor(path),
  })
const SET_SIZE: Import = {
  module: WASI,
  name: "fd_filestat_set_size",
  params: [I32, I64],
  results: [I32],
}
const REWRITES = [EXIT, SPAWN, moves("fd_read"), moves("fd_write"), SET_SIZE]
const [NEW, OWN] = [4, 5]
/** What the thread of `rewrites` adds to its status, and the one in a program that takes its place. */
export const [ITS, NOT_ITS] = [5, 77]
/**
 * Starts a thread, and before that has begun it writes what it can read from descriptor 4 into its own file, which is 5. With
 * `size` it only makes that so long. Its status is what the thread adds.
 */
export const rewrites = (size?: bigint): Uint8Array<ArrayBuffer> => {
  const length = constant(MOVED).concat(0x28, WORD)
  const copy = [NEW, LIST, 1, MOVED]
    .flatMap(constant)
    .concat(call(2), DROP, constant(LIST + 4), length, STORE, WORD)
    .concat([OWN, LIST, 1, MOVED].flatMap(constant), call(3), DROP)
  return threaded({
    imports: REWRITES,
    pages: 4,
    main: spawnOrExit(ITS).concat(
      size === undefined ? copy : [],
      constant(OWN),
      size === undefined ? length.concat(EXTEND) : wide(size),
      call(4),
      DROP,
      waitUntil(DONE, 1, 0),
      exit(read(SUM)),
    ),
    thread: add(SUM, given).concat(isDone),
    data: [{ at: LIST, bytes: words(1 << 16, 3 << 16) }],
  })
}
/** Its thread would do something else in the memory of `rewrites`. */
export const takesPlace = threaded({
  imports: REWRITES,
  pages: 4,
  main: exit(constant(NO_THREAD)),
  thread: add(SUM, constant(NOT_ITS)).concat(isDone),
})
/** Grows by `pages` until it gets no more. Its status is how many times it did. */
export const growsShared = (pages: number, more: Partial<Shape> = {}): Uint8Array<ArrayBuffer> =>
  threaded({
    ...more,
    main: [Op.LOOP, VOID].concat(
      constant(pages),
      Op.MEMORY_GROW,
      0,
      constant(-1),
      Op.I32_NE,
      Op.IF,
      VOID,
      [Op.LOCAL_GET, 0],
      constant(1),
      Op.I32_ADD,
      Op.LOCAL_SET,
      0,
      Op.BR,
      1,
      Op.END,
      Op.END,
      exit([Op.LOCAL_GET, 0]),
    ),
    thread: [],
  })
