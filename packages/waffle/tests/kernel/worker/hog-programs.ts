/** Programs that keep a Worker or the kernel's lock busy, each in one way. */
import { MOST_LOCALS } from "../../../kernel/worker/long-code.ts"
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

const WASI = "wasi_snapshot_preview1"
const READ: Import = { module: WASI, name: "fd_read", params: [I32, I32, I32, I32], results: [I32] }
const WRITE: Import = {
  module: WASI,
  name: "fd_write",
  params: [I32, I32, I32, I32],
  results: [I32],
}
const SEEK: Import = { module: WASI, name: "fd_seek", params: [I32, I64, I32, I32], results: [I32] }
const RANDOM: Import = { module: WASI, name: "random_get", params: [I32, I32], results: [I32] }
const POLL: Import = {
  module: WASI,
  name: "poll_oneoff",
  params: [I32, I32, I32, I32],
  results: [I32],
}
const STAT: Import = {
  module: WASI,
  name: "path_filestat_get",
  params: [I32, I32, I32, I32, I32],
  results: [I32],
}
const MIB = 1 << 20
const PAGES_PER_MIB = 16
/** The piece at 0 is what lies from 1 MiB on. */
const [PIECE, OUT, PATH] = [0, 16, 64]

const forever = (code: readonly number[], more: Partial<Shape> = {}): Uint8Array<ArrayBuffer> =>
  build({
    functions: [{ code: [Op.LOOP, VOID].concat(code, Op.BR, 0, Op.END), export: "_start" }],
    ...more,
  })
const fill = (bytes: number): Uint8Array<ArrayBuffer> =>
  forever(constant(MIB).concat(constant(1), constant(bytes), Op.MISC, Misc.MEMORY_FILL, 0), {
    pages: PAGES_PER_MIB + Math.ceil(bytes / 65536),
  })
const piece = (bytes: number) => ({
  pages: PAGES_PER_MIB * (1 + bytes / MIB),
  data: [{ at: PIECE, bytes: new Uint8Array(new Uint32Array([MIB, bytes]).buffer) }],
})
const FROM_START = constant(0).concat(wide(0n), constant(0), constant(OUT), call(1), DROP)
const move = (which: Import, bytes: number): Uint8Array<ArrayBuffer> =>
  forever(
    FROM_START.concat(constant(0), constant(PIECE), constant(1), constant(OUT), call(0), DROP),
    { imports: [which, SEEK], ...piece(bytes) },
  )
/** `length` bytes through a directory and back. */
const winding = (length: number): Uint8Array => new TextEncoder().encode("a/../".repeat(length / 5))

export interface HogProgram {
  readonly program?: Uint8Array<ArrayBuffer>
  /** What the shell runs. The program is `/work/h`. */
  readonly script?: string
  /** What has to be there before. */
  readonly before?: string
}
/** In MiB. The file has to fit into the store of a page. */
const BIG = 32
/** An engine takes ten million. `long-work.ts` allows fewer. */
const ENTRIES = 500_000
/** `count` divisions that need each other's results. No loop check comes between them. */
const divisions = (count: number): Uint8Array<ArrayBuffer> => {
  const [REM, OR, CONST] = [0x82, 0x84, 0x42]
  const step = [Op.LOCAL_GET, 0, Op.LOCAL_GET, 1, REM, Op.LOCAL_GET, 1, OR, Op.LOCAL_SET, 0]
  const all = Array.from({ length: count * step.length }, (_, i) => step[i % step.length]!)
  return build({
    functions: [
      {
        locals: [I64, I64],
        code: [CONST, 0x7f, Op.LOCAL_SET, 1, CONST, 0x7e, Op.LOCAL_SET, 0, Op.LOOP, VOID].concat(
          all,
          Op.BR,
          0,
          Op.END,
        ),
        export: "_start",
      },
    ],
  })
}
/** Counts to `rounds` and ends. */
export const spin = (rounds: number): Uint8Array<ArrayBuffer> =>
  build({
    functions: [
      {
        locals: [I32],
        code: [Op.LOOP, VOID, Op.LOCAL_GET, 0].concat(
          constant(1),
          Op.I32_ADD,
          Op.LOCAL_TEE,
          0,
          constant(rounds),
          Op.I32_LT_U,
          Op.BR_IF,
          0,
          Op.END,
        ),
        export: "_start",
      },
    ],
  })
/** About `bytes` of functions with loops and calls, as a compiler makes them. It ends at once. */
export function large(bytes: number): Uint8Array<ArrayBuffer> {
  const LOOPS = 100
  const step = [
    Op.LOOP,
    VOID,
    Op.LOCAL_GET,
    0,
    0x28,
    2,
    0,
    Op.LOCAL_GET,
    1,
    Op.I32_ADD,
    Op.LOCAL_TEE,
    1,
    Op.BR_IF,
    0,
    Op.END,
  ].concat(call(0), Op.LOCAL_GET, 0, constant(8), Op.I32_ADD, Op.LOCAL_SET, 0)
  const code = Array.from({ length: LOOPS }, () => step).flat()
  const some = { code, locals: [I32, I32] }
  return build({
    functions: [{ code: [], export: "_start" } as Func].concat(
      Array.from({ length: Math.ceil(bytes / code.length) }, () => some),
    ),
  })
}
/** Takes 1 GiB of memory at a time until it gets no more, and sleeps then. */
export const GREEDY: Uint8Array<ArrayBuffer> = build({
  imports: [
    {
      module: "runtime_proc",
      name: "clock_nanosleep",
      params: [I32, I32, I32, I32],
      results: [I32],
    },
  ],
  functions: [
    {
      code: [Op.LOOP, VOID].concat(
        constant(16384),
        Op.MEMORY_GROW,
        0,
        constant(-1),
        Op.I32_EQ,
        0x45,
        Op.BR_IF,
        0,
        Op.END,
        constant(1),
        constant(0),
        constant(0),
        constant(0),
        call(0),
        DROP,
      ),
      export: "_start",
    },
  ],
  pages: 1,
  data: [{ at: 0, bytes: new Uint8Array(new Uint32Array([1000]).buffer) }],
})
export const HOG_PROGRAMS: Readonly<Record<string, HogProgram>> = {
  nothing: { script: "sleep 1000; :" },
  "a loop": { program: forever([]) },
  "a loop of 100,000 divisions": { program: divisions(100_000) },
  "calls with 10,000 locals": {
    program: build({
      functions: [
        { code: [Op.LOOP, VOID].concat(call(1), Op.BR, 0, Op.END), export: "_start" },
        { locals: Array.from({ length: MOST_LOCALS }, () => I64), code: [] },
      ],
    }),
  },
  "fills of 4 KiB": { program: fill(4096) },
  "fills of 1 MiB": { program: fill(MIB) },
  "fills of 1 GiB": { program: fill(1024 * MIB) },
  "table fills": {
    program: forever(
      constant(0).concat(0xd0, 0x70, constant(ENTRIES), Op.MISC, Misc.TABLE_FILL, 0),
      { table: ENTRIES },
    ),
  },
  "random bytes, 256 MiB": {
    program: forever(constant(MIB).concat(constant(256 * MIB), call(0), DROP), {
      imports: [RANDOM],
      pages: PAGES_PER_MIB * 257,
    }),
  },
  "reads of /dev/zero, 1 GiB": { program: move(READ, 1024 * MIB), script: "/work/h </dev/zero" },
  [`reads of a file, ${BIG} MiB`]: {
    program: move(READ, BIG * MIB),
    before: `head -c ${BIG * MIB} /dev/zero >/work/big`,
    script: "/work/h </work/big",
  },
  [`writes to a file, ${BIG} MiB`]: {
    program: move(WRITE, BIG * MIB),
    script: "/work/h 0<>/work/big",
  },
  "polls of 1,024 things": {
    program: forever(
      constant(MIB).concat(
        constant(1),
        constant(1024 * 48),
        Op.MISC,
        Misc.MEMORY_FILL,
        0,
        constant(MIB),
        constant(2 * MIB),
        constant(1024),
        constant(OUT),
        call(0),
        DROP,
      ),
      { imports: [POLL], pages: 48 },
    ),
  },
  "stat of a path with 819 steps": {
    program: forever(
      constant(3).concat(
        constant(1),
        constant(PATH),
        constant(4095),
        constant(8192),
        call(0),
        DROP,
      ),
      { imports: [STAT], data: [{ at: PATH, bytes: winding(4095) }] },
    ),
    before: "mkdir -p /work/a",
  },
  "files of 12 MiB come and go": {
    script: "while :; do head -c 12000000 /dev/zero >/work/b; rm /work/b; done",
  },
  // Each time it is another file, so it has to be looked through and compiled again.
  "new programs of 8 MB": {
    program: large(8 * MIB),
    script: "while :; do printf '\\0\\2\\1x' >>/work/h; /work/h; done",
  },
}
