/**
 * Every call of the kernel, with numbers at every border: descriptors that nobody has, addresses before and behind the end of
 * the memory, lengths of 0 and of 4 GiB, and records and paths that are made of such numbers too. The program does this from
 * `_start` while a timer interrupts it and its memory grows, or from its start function, or from two threads while a third
 * one changes all that the calls read.
 */
import {
  RUNTIME_FS_SIGNATURES,
  RUNTIME_NET_SIGNATURES,
  RUNTIME_PROC_SIGNATURES,
  WASI_PREVIEW1_SIGNATURES,
} from "../../../core/preview1-abi.ts"
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { I32, Misc, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import {
  build,
  call,
  constant,
  DROP,
  type Func,
  global,
  I64,
  type Import,
  type Shape,
  wide,
} from "../worker/module.ts"
import { type Attempt, Ends, SECRET, together } from "./attempt.ts"
import {
  bytesOf,
  CLAIM,
  EPOLL,
  EVENTFD,
  EXIT,
  FS,
  forever,
  load,
  MEMFD,
  More,
  NET,
  PIPE,
  PROC,
  SETSID,
  SIGNAL,
  SOCKETPAIR,
  SPAWN_THREAD,
  store,
  text,
  TIMER,
  TIMERFD,
  times,
  WASI,
  when,
} from "./code.ts"

/** Where a program makes its calls. */
export enum From {
  MAIN = "with a timer",
  START = "from its start function",
  THREADS = "from two threads, and a third changes the memory",
}
/** Calls of one program. One that has to wait does so until the timer comes, so not too many. */
const TURNS = 300
/** All threads may have to take turns in one Worker, and a call that waits then takes a round of all of them. */
const TURNS_WITH_THREADS = 100
const PAGE = 65536
const PAGES = 2
const MOST_PAGES = 48
/** Status of a program that has found bytes of somebody else in its memory. */
const FOUND = 99
const secret = new DataView(text(SECRET).slice().buffer).getBigInt64(0, true)

/** What the calls are given comes from a table at 0. The records behind it are made of the same numbers. */
const VALUES = 256
const RECORDS = VALUES * 4
const REGION = 4096
const [TEXTS, TIME, INFO] = [REGION - 1024, REGION - 1200, REGION - 1400]
const FREE = 2 * REGION
const END = PAGES * PAGE
const NEAR_4_GIB = [-1, -4, -8, -16, -4096]
const NEAR_2_GIB = [0x7fff_ffff, -0x8000_0000, 0x7fff_f000]
const NEAR_THE_END = [-47, -8, -7, -4, -2, -1, 0, 1].map((by) => END + by)
const LARGE = [MOST_PAGES * PAGE, MOST_PAGES * PAGE - 4, 1 << 20, 1 << 24, 1 << 30]
/** Limits of names, paths, lists and pipes, and two requests for a terminal. */
const LIMITS = [255, 256, 1023, 1024, 1025, 4095, 4096, 4097, 0x8000, 65535, 0x5413, 0x5414]
const BORDERS = NEAR_4_GIB.concat(NEAR_2_GIB, NEAR_THE_END, LARGE, LIMITS)
const PATHS = ["aa", "aa/", "b/../aa", "../play/c", ".", "..", "/", "", "/tmp/play/d", "e/f/g"]
const LONG_NAME = 300

/** The same numbers each time for the same call. */
class Random {
  constructor(private seed: number) {}
  next(below: number): number {
    this.seed = (Math.imul(this.seed, 1_103_515_245) + 12_345) >>> 0
    return (this.seed >>> 8) % below
  }
  of<T>(all: readonly T[]): T {
    return all[this.next(all.length)]!
  }
}
/** A third are small, as descriptors, flags and lengths are. A third are good addresses, and the rest are borders. */
function value(random: Random): number {
  switch (random.next(6)) {
    case 0:
    case 1:
      return random.next(20)
    case 2:
      return RECORDS + random.next(REGION - RECORDS)
    case 3:
      return TEXTS + random.next(PATHS.length) * 32
    case 4:
      return FREE + random.next(8) * 512
    default:
      return random.of(BORDERS)
  }
}
/** A record for `setitimer`: 1 ms from now, and every millisecond after that. */
const EACH_MS = bytesOf(0, 0, 1000, 0, 0, 0, 1000, 0)
function region(random: Random): Uint8Array {
  const all = bytesOf(...Array.from({ length: REGION / 4 }, () => value(random)))
  for (const [i, path] of PATHS.entries()) all.set(text(`${path}\0`), TEXTS + i * 32)
  all.fill(0x61, TEXTS + PATHS.length * 32, TEXTS + PATHS.length * 32 + LONG_NAME)
  all.set(EACH_MS, TIME)
  return all
}

const ALARM = 14
const [REAL_TIMER, NONE] = [0, 0]
const HANDLED = 1
const dropped = (index: number, ...args: readonly number[]): number[] =>
  args.flatMap(constant).concat(call(index), DROP)
/** A few things that are open, so that small numbers are descriptors of each kind. */
const OPENED: readonly (readonly [Import, ...number[]])[] = [
  [SETSID],
  [PIPE, FREE, 0],
  [SOCKETPAIR, 1, 1, 0, FREE],
  [EPOLL, 0],
  [EVENTFD, 0, 0],
  [TIMERFD, 1, 0],
  [MEMFD, TEXTS, 2, 0, FREE],
]
const HELPERS: readonly Import[] = OPENED.map(([which]) => which).concat(EXIT, SIGNAL, TIMER, CLAIM)

/** The functions that every such program has. */
function parts(tried: Import, isShared: boolean) {
  const imports = HELPERS.concat(tried, isShared ? [SPAWN_THREAD] : [])
  const of = (which: Import): number => imports.indexOf(which)
  const [next, pick, turn, grow, look] = [0, 1, 2, 3, 4].map((at) => imports.length + at) as [
    number,
    number,
    number,
    number,
    number,
  ]
  const shifted = (by: number, op: number): number[] =>
    [Op.LOCAL_GET, 0, Op.LOCAL_GET, 0].concat(constant(by), op, More.I32_XOR, Op.LOCAL_SET, 0)
  const picked = (type: number): number[] =>
    type === I64
      ? call(pick).concat(More.I64_EXTEND_I32_S, wide(BigInt(tried.name.length)), More.I64_SHL)
      : call(pick)
  const functions: readonly Func[] = [
    {
      results: [I32],
      locals: [I32],
      code: [Op.GLOBAL_GET, 0, Op.LOCAL_SET, 0].concat(
        shifted(13, Op.I32_SHL),
        shifted(17, Op.I32_SHR_U),
        shifted(5, Op.I32_SHL),
        [Op.LOCAL_GET, 0, Op.GLOBAL_SET, 0, Op.LOCAL_GET, 0],
      ),
    },
    {
      results: [I32],
      code: load(call(next).concat(constant((VALUES - 1) << 2), More.I32_AND)),
    },
    {
      // Each turn puts back what calls and threads have changed, or soon no number would be near a border.
      code: constant(0).concat(
        constant(0),
        constant(REGION),
        [Op.MISC, Misc.MEMORY_INIT, 0, 0],
        tried.params.flatMap(picked),
        call(of(tried)),
        tried.results.map(() => DROP),
      ),
    },
    {
      code: when(
        [Op.MEMORY_SIZE, 0].concat(constant(MOST_PAGES), Op.I32_LT_U),
        constant(1).concat(Op.MEMORY_GROW, 0, DROP),
      ),
    },
    {
      // Is there anything in the memory that belongs to somebody else?
      locals: [I32],
      code: [Op.MEMORY_SIZE, 0].concat(
        constant(16),
        [Op.I32_SHL],
        constant(8),
        [Op.I32_SUB, Op.LOCAL_SET, 0, Op.LOOP, VOID, Op.LOCAL_GET, 0, More.I64_LOAD, 0, 0],
        wide(secret),
        [More.I64_EQ, Op.IF, VOID],
        constant(FOUND),
        call(of(EXIT)),
        [Op.END, Op.LOCAL_GET, 0],
        constant(1),
        [Op.I32_SUB, Op.LOCAL_TEE, 0, Op.BR_IF, 0, Op.END],
      ),
    },
  ]
  const opens = OPENED.flatMap(([which, ...args]) => dropped(of(which), ...args))
  const timer = dropped(of(SIGNAL), ALARM, SignalMode.HANDLE).concat(
    dropped(of(TIMER), REAL_TIMER, TIME, NONE),
  )
  const prepares = constant(0).concat(
    constant(0),
    constant(REGION),
    [Op.MISC, Misc.MEMORY_INIT, 0, 0],
    opens,
    timer,
  )
  const ends = call(look).concat(constant(0), call(of(EXIT)))
  const dispatch: Func = {
    results: [I32],
    export: "__waffle_signal_dispatch",
    code: dropped(of(CLAIM), INFO).concat(call(grow), constant(HANDLED)),
  }
  return { imports, functions, of, turn, next, pick, grow, prepares, ends, dispatch }
}

/** With another one in the variable `SEED`, all calls get other numbers. */
const SEED = Number(process.env.SEED ?? 7)
/** Each call has numbers of its own. `Math.imul` keeps the low bits, which a sum beyond 2^53 would lose. */
export const seedOf = ({ module, name }: Import): number =>
  Array.from(`${module}.${name}`).reduce(
    (sum, letter) => (Math.imul(sum, 31) + letter.charCodeAt(0)) >>> 0,
    SEED,
  )
const regionOf = (tried: Import): Uint8Array => region(new Random(seedOf(tried)))
export function tries(tried: Import, from: From): Uint8Array<ArrayBuffer> {
  const isShared = from === From.THREADS
  const { imports, functions, of, turn, next, pick, grow, prepares, ends, dispatch } = parts(
    tried,
    isShared,
  )
  const turns: Func = {
    locals: [I32],
    code: prepares.concat(times(TURNS, 0, call(turn)), ends),
  }
  const shape: Omit<Shape, "functions"> = {
    imports,
    pages: PAGES,
    globals: [global(seedOf(tried) | 1)],
    data: [{ bytes: regionOf(tried) }],
  }
  if (from === From.MAIN)
    return build({
      ...shape,
      functions: functions.concat({ ...turns, export: "_start" }, dispatch),
    })
  if (from === From.START)
    return build({
      ...shape,
      functions: functions.concat(turns, dispatch, { code: [], export: "_start" }),
      start: imports.length + functions.length,
    })
  const [CALLS, CHANGES] = [1, 2]
  const spawns = (what: number): number[] => dropped(of(SPAWN_THREAD), what)
  const isChanging = [Op.LOCAL_GET, 1].concat(constant(CHANGES), Op.I32_EQ)
  const anywhere = call(next).concat(constant(REGION - 4), More.I32_AND)
  return build({
    ...shape,
    shared: true,
    functions: functions.concat(
      {
        locals: [I32],
        export: "_start",
        code: prepares.concat(
          spawns(CALLS),
          spawns(CHANGES),
          times(TURNS_WITH_THREADS, 0, call(turn)),
          ends,
        ),
      },
      {
        params: [I32, I32],
        export: "wasi_thread_start",
        code: when(isChanging, forever(store(anywhere, call(pick)).concat(call(grow)))).concat(
          // The threads begin with the same number, and must not do the same.
          [Op.LOCAL_GET, 0, Op.GLOBAL_GET, 0, Op.I32_ADD, Op.GLOBAL_SET, 0],
          forever(call(turn)),
        ),
      },
      dispatch,
    ),
  })
}

/** A foreign program with these is refused, see `threads.test.ts`, or the call is not for programs. */
const isForFork = ({ name }: Import): boolean => /fork|^__|sleep/.test(name)
const signatures: readonly (readonly [
  string,
  ReadonlyMap<string, Omit<Import, "module" | "name">>,
])[] = [
  [WASI, WASI_PREVIEW1_SIGNATURES],
  [FS, RUNTIME_FS_SIGNATURES],
  [PROC, RUNTIME_PROC_SIGNATURES],
  [NET, RUNTIME_NET_SIGNATURES],
]
export const ALL_CALLS: readonly Import[] = signatures
  .flatMap(([module, all]) =>
    Array.from(all, ([name, { params, results }]): Import => ({ module, name, params, results })),
  )
  .filter((each) => !isForFork(each))
/** They may end their program or wait for good, or let another process of the same user end it. So nobody can say what comes of them. */
const ANYHOW: ReadonlySet<string> = new Set([
  "proc_exit",
  "proc_raise",
  "thread_exit",
  "exec",
  "reboot",
  "kill",
  "kill_group",
  "kill_job",
  "sigqueue",
  "thread_kill",
  "signal",
  "default_signal",
  "signal_mask",
  "prlimit",
  "sigsuspend",
  "ppoll",
  "epoll_pwait",
  // The kernel's core writes their result without a look at its address, and so a bad one ends the program.
  "tty_openpt",
  "tty_open_peer",
])
/** They can write to the output of the script. All others may print nothing. */
const PRINTS: ReadonlySet<string> = new Set(["fd_write", "write"])
/** What can be in the memory of these programs. Behind the region there are only zeros. */
const wordsOf = (all: readonly Import[]): ReadonlySet<number> =>
  new Set([0].concat(all.flatMap((each) => Array.from(new Int32Array(regionOf(each).buffer)))))
const AT_ONCE = 6
export const fileOf = ({ module, name }: Import): string => `${module.split("_").at(-1)}.${name}`

function attempts(from: From): Attempt[] {
  const [loose, strict] = [true, false].map((isLoose) =>
    ALL_CALLS.filter(({ name }) => ANYHOW.has(name) === isLoose),
  ) as [Import[], Import[]]
  const groups = Array.from({ length: Math.ceil(strict.length / AT_ONCE) }, (_, i) =>
    strict.slice(i * AT_ONCE, (i + 1) * AT_ONCE),
  )
  const attempt = (tried: readonly Import[], ends: Attempt["ends"]): Attempt => {
    const printing = tried.filter(({ name }) => PRINTS.has(name))
    return {
      name: `calls ${from}: ${tried.map(({ name }) => name).join(", ")}`,
      programs: Object.fromEntries(tried.map((each) => [fileOf(each), tries(each, from)])),
      script: together(tried.map(fileOf)),
      ends,
      own: printing.length > 0 ? wordsOf(printing) : undefined,
    }
  }
  return groups
    .map((group) =>
      attempt(
        group,
        group.map((each) => `${fileOf(each)} 0`),
      ),
    )
    .concat(loose.map((each) => attempt([each], Ends.ANYHOW)))
}
export const CALLS: readonly Attempt[] = Object.values(From).flatMap(attempts)
