/** One instruction or one call that moves very much must let others have their turn, and still do what it says. */
import { readFile } from "node:fs/promises"
import { afterEach, expect, test } from "bun:test"
import { rewriteInterruptsOwned } from "../../../interrupt/rewriter-internal.ts"
import { bootReleased } from "../check.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import { Ask } from "../../../kernel/worker/first-memory.ts"
import { MANY_LOCALS, MOST_LOCALS } from "../../../kernel/worker/long-code.ts"
import { MOST_ENTRIES, MOST_UNCOUNTED, STEP } from "../../../kernel/worker/long-work.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { prepare } from "../../../kernel/worker/prepare.ts"
import { type SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { undone } from "../../../kernel/worker/undo.ts"
import { get, I32, Misc, Op } from "../../../kernel/worker/wasm-code.ts"
import { OpenFlag } from "../core.ts"
import { build, call, constant, type Func, I64, type Import, type Shape, wide } from "./module.ts"

const PAGE = 65536
const MIB = 1 << 20
const PAGES = 96
const ALL = [0, 1, 2].flatMap(get)
const FILL = [Op.MISC, Misc.MEMORY_FILL, 0]
const COPY = [Op.MISC, Misc.MEMORY_COPY, 0, 0]
const three = { params: [I32, I32, I32] }
const LOADED: Partial<Shape> = { pages: PAGES, data: [{ at: 5, bytes: new Uint8Array(1) }] }

interface Moves {
  readonly memory: WebAssembly.Memory
  fill(to: number, value: number, bytes: number): void
  copy(to: number, from: number, bytes: number): void
  small(): void
  readonly __waffle_ask?: WebAssembly.Table
}
const MOVES = build({
  ...LOADED,
  functions: [
    { ...three, code: ALL.concat(FILL), export: "fill" },
    { ...three, code: ALL.concat(COPY), export: "copy" },
    { code: constant(1).concat(constant(2), constant(MOST_UNCOUNTED), FILL), export: "small" },
    { code: [], export: "_start" },
  ],
})
/** A Wasm function that can be in a table. */
function asked(call: (bytes: number) => number): WebAssembly.ExportValue {
  const pass = build({
    imports: [{ module: "m", name: "f", params: [I32], results: [I32] }],
    functions: [{ params: [I32], results: [I32], code: get(0).concat(call0()), export: "f" }],
  })
  return new WebAssembly.Instance(new WebAssembly.Module(pass), { m: { f: call } }).exports.f!
}
const call0 = (): number[] => call(0)
function pair(): { readonly plain: Moves; readonly stepped: Moves; readonly pauses: number[] } {
  const pauses: number[] = []
  const load = (bytes: Uint8Array<ArrayBuffer>): Moves =>
    new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports as unknown as Moves
  const stepped = load(prepare(MOVES).bytes)
  stepped.__waffle_ask!.set(
    Ask.PAUSE,
    asked((bytes) => pauses.push(bytes)),
  )
  return { plain: load(MOVES), stepped, pauses }
}
function trapOf(work: () => void): string {
  try {
    work()
    return "none"
  } catch (error) {
    return error instanceof WebAssembly.RuntimeError ? "trap" : String(error)
  }
}
const isSame = (a: Moves, b: Moves): boolean =>
  Buffer.compare(new Uint8Array(a.memory.buffer), new Uint8Array(b.memory.buffer)) === 0

test("in steps, fill and copy do the same as the instruction", () => {
  const { plain, stepped, pauses } = pair()
  const end = PAGES * PAGE
  let seed = 7
  const random = (below: number): number => (seed = Math.imul(seed, 48271) >>> 1) % below
  const pattern = Uint8Array.from({ length: end }, () => random(256))
  for (const { memory } of [plain, stepped]) new Uint8Array(memory.buffer).set(pattern)
  const near = (at: number): number => Math.max(0, at + random(9) - 4)
  const places = (): number =>
    [random(end), near(0), near(end), near(STEP), near(2 * STEP)][random(5)]!
  const lengths = (): number =>
    [random(end), random(100), near(STEP), near(end), 3 * STEP + random(10), 0][random(6)]!
  for (let i = 0; i < 400; i++) {
    const [to, from, bytes] = [places(), places(), lengths()]
    const value = random(256)
    for (const which of ["fill", "copy"] as const) {
      const [a, b] = [plain, stepped].map((moves) =>
        trapOf(() =>
          which === "fill" ? moves.fill(to, value, bytes) : moves.copy(to, from, bytes),
        ),
      )
      expect([which, to, from, bytes, b]).toEqual([which, to, from, bytes, a])
      if (!isSame(plain, stepped)) throw new Error(`${which}(${to}, ${from}, ${bytes}) differs`)
    }
  }
  expect(pauses.length).toBeGreaterThan(100)
})

test("addresses near 4 GiB trap as before, and change nothing", () => {
  const { plain, stepped } = pair()
  for (const [to, from, bytes] of [
    [-1, 0, 2],
    [-1, 0, 1],
    [0, -1, 2 * STEP],
    [-STEP, 0, STEP],
    [-STEP, 0, STEP + 1],
    [1, 0, -1],
    [0, 1, -1],
    [0, 0, -1],
    [PAGES * PAGE, 0, 0],
    [PAGES * PAGE + 1, 0, 0],
  ] as const) {
    for (const which of ["fill", "copy"] as const) {
      const [a, b] = [plain, stepped].map((moves) => trapOf(() => moves[which](to, from, bytes)))
      expect([which, to, from, bytes, b]).toEqual([which, to, from, bytes, a])
      expect(isSame(plain, stepped)).toBe(true)
    }
  }
})

test("the kernel is asked after each step, and also after many small ones", () => {
  const { stepped, pauses } = pair()
  stepped.fill(0, 1, 5 * STEP)
  expect(pauses.length).toBe(5)
  pauses.length = 0
  for (let i = 0; i < 1024; i++) stepped.fill(0, 1, STEP / 256)
  expect(pauses.length).toBeGreaterThanOrEqual(3)
  expect(pauses.every((bytes) => bytes >>> 0 >= STEP)).toBe(true)
  pauses.length = 0
  for (let i = 0; i < 10_000; i++) stepped.small()
  expect(pauses.length).toBe(0)
})

const NULL_FUNCTION = [0xd0, 0x70]
interface Tables {
  fill(entries: number): void
  grow(entries: number): number
  readonly __waffle_ask: WebAssembly.Table
}
const withTable = (entries: number): Uint8Array<ArrayBuffer> =>
  build({
    functions: [
      {
        params: [I32],
        code: constant(0).concat(NULL_FUNCTION, get(0), Op.MISC, Misc.TABLE_FILL, 0),
        export: "fill",
      },
      {
        params: [I32],
        results: [I32],
        code: NULL_FUNCTION.concat(get(0), Op.MISC, Misc.TABLE_GROW, 0),
        export: "grow",
      },
      { code: [], export: "_start" },
    ],
    table: entries,
  })
test("the entries of a table count, and there is a limit to them", () => {
  const { fill, grow, __waffle_ask } = new WebAssembly.Instance(
    new WebAssembly.Module(prepare(withTable(1000)).bytes),
  ).exports as unknown as Tables
  let pauses = 0
  __waffle_ask.set(
    Ask.PAUSE,
    asked(() => pauses++),
  )
  for (let i = 0; i < 200; i++) fill(1000)
  expect(pauses).toBeGreaterThanOrEqual(10)
  expect(trapOf(() => fill(1001))).toBe("trap")
  expect(trapOf(() => fill(1 << 26))).toBe("trap")
  expect(grow(MOST_ENTRIES)).toBe(-1)
  expect(grow(MOST_ENTRIES - 1000)).toBe(1000)
  expect(() => prepare(withTable(MOST_ENTRIES + 1))).toThrow("too large")
})

// Counted here and not in the kernel by turns: an engine may leave out a call that does nothing, and the time with it.
test("each call of a function with many locals counts them", () => {
  const { few, many, __waffle_ask } = new WebAssembly.Instance(
    new WebAssembly.Module(
      prepare(
        build({
          functions: [
            { ...withLocals(MANY_LOCALS - 1), export: "few" },
            { ...withLocals(MOST_LOCALS), export: "many" },
            { code: [], export: "_start" },
          ],
        }),
        false,
        true,
      ).bytes,
    ),
  ).exports as unknown as Record<"few" | "many", () => void> & {
    readonly __waffle_ask: WebAssembly.Table
  }
  let pauses = 0
  __waffle_ask.set(
    Ask.PAUSE,
    asked(() => pauses++),
  )
  for (let i = 0; i < 1000; i++) few()
  expect(pauses).toBe(0)
  for (let i = 0; i < 1000; i++) many()
  expect(pauses).toBeGreaterThanOrEqual(100)
})

testReleased(
  "a copy of any program without threads can be prepared as one that nobody vouches for",
  async () => {
    // Of the released programs only these can become again what they were before the build packed them. `git` has threads.
    for (const name of ["bash.wasm", "git.wasm"]) {
      const source = undone(await readFile(`${RELEASE}/${name}`))
      const known = tryPrepare(source, false)
      if (typeof known === "string") continue
      const strict = tryPrepare(withChecks(source), true)
      if (hasSharedMemory(source)) {
        expect([name, strict]).toEqual([
          name,
          expect.stringContaining("a memory that threads share"),
        ])
        continue
      }
      if (typeof strict === "string") throw new Error(`${name}: ${strict}`)
      expect([name, WebAssembly.validate(strict)]).toEqual([name, true])
      console.log(
        `${name}: ${source.length} bytes, ${known.length} prepared, ${strict.length} when nobody vouches for it`,
      )
    }
  },
  60_000,
)
/** A released program has its loop checks already, and is refused when it comes from somebody else. */
function withChecks(source: Uint8Array): Uint8Array {
  const { imports } = WebAssembly.Module
  if (
    imports(new WebAssembly.Module(source as Uint8Array<ArrayBuffer>)).some(
      ({ name }) => name === "__waffle_fatal",
    )
  )
    return source
  return rewriteInterruptsOwned(new Uint8Array(source))
}
/** Only a program with threads imports its memory. */
const hasSharedMemory = (source: Uint8Array): boolean =>
  WebAssembly.Module.imports(new WebAssembly.Module(source as Uint8Array<ArrayBuffer>)).some(
    ({ kind }) => kind === "memory",
  )
function tryPrepare(source: Uint8Array, isStrict: boolean): Uint8Array<ArrayBuffer> | string {
  try {
    return prepare(source, false, isStrict).bytes
  } catch (error) {
    return String(error)
  }
}

// In the kernel

const WASI = "wasi_snapshot_preview1"
const EXIT: Import = { module: WASI, name: "proc_exit", params: [I32], results: [] }
const list = { params: [I32, I32, I32, I32], results: [I32] }
const placed = { params: [I32, I32, I32, I64, I32], results: [I32] }
const NE = 0x47
const LOAD = [0x28, 2, 0]
/** The list with one piece is at 0, or two from 0 on, and the count comes to 16. */
const [LIST, COUNT, DATA] = [0, 16, MIB]
const expected = (bytes: number): number[] =>
  DROP_ERRNO.concat(
    constant(COUNT),
    LOAD,
    constant(bytes),
    NE,
    Op.IF,
    0x40,
    constant(3),
    call(1),
    Op.END,
  )
/** Leave with the errno, if there is one. */
const DROP_ERRNO = [Op.LOCAL_TEE, 0, Op.IF, 0x40, Op.LOCAL_GET, 0, Op.CALL, 1, Op.END]
interface Long {
  readonly name: string
  readonly shape: Shape
  readonly script?: string
}
const run = (
  which: Omit<Import, "module">,
  code: readonly number[],
  bytes: number,
  pieces: readonly number[] = [DATA, bytes],
): Shape => ({
  imports: [{ module: WASI, ...which }, EXIT],
  functions: [{ locals: [I32], code, export: "_start" } satisfies Func],
  pages: (DATA + bytes) / PAGE + 1,
  data: [{ at: LIST, bytes: new Uint8Array(new Int32Array(pieces).buffer) }],
})
const LISTED = constant(LIST).concat(constant(1))
const HUGE = 1024 * MIB
const BIG = 256 * MIB
const [REM, OR, SET_WIDE] = [0x82, 0x84, 0x42]
/** One division that needs the result of the one before. */
const DIVISION = [Op.LOCAL_GET, 1, Op.LOCAL_GET, 2, REM, Op.LOCAL_GET, 2, OR, Op.LOCAL_SET, 1]
const times = (count: number, code: readonly number[]): number[] =>
  Array.from({ length: count * code.length }, (_, i) => code[i % code.length]!)
const withLocals = (count: number): Func => ({
  locals: Array.from({ length: count }, () => I64),
  code: [],
})
/** `turns` turns of a loop. The second local is not 0. */
const loops = (turns: number, code: readonly number[]): Shape => ({
  functions: [
    {
      locals: [I32, I64, I64],
      code: [SET_WIDE, 0x7f, Op.LOCAL_SET, 2, SET_WIDE, 0x7e, Op.LOCAL_SET, 1].concat(
        constant(turns),
        Op.LOCAL_SET,
        0,
        Op.LOOP,
        0x40,
        code,
        Op.LOCAL_GET,
        0,
        constant(1),
        Op.I32_SUB,
        Op.LOCAL_TEE,
        0,
        Op.BR_IF,
        0,
        Op.END,
      ),
      export: "_start",
    } satisfies Func,
  ],
})
const JUMP = [Op.BLOCK, 0x40].concat(times(48, DIVISION), Op.BR, 0, times(10, DIVISION), Op.END)
const LONG: readonly Long[] = [
  { name: "a loop of 100,000 divisions", shape: loops(100, times(100_000, DIVISION)) },
  { name: "the same with jumps over a part of them", shape: loops(100, times(2000, JUMP)) },
  {
    name: "a fill of 1 GiB",
    shape: run(
      { name: "sched_yield", params: [], results: [I32] },
      constant(DATA).concat(constant(1), constant(HUGE), FILL),
      HUGE,
    ),
  },
  {
    name: "a copy of 512 MiB",
    shape: run(
      { name: "sched_yield", params: [], results: [I32] },
      constant(DATA).concat(constant(DATA + HUGE / 2), constant(HUGE / 2), COPY),
      HUGE,
    ),
  },
  {
    name: "256 MiB of random bytes",
    shape: run(
      { name: "random_get", params: [I32, I32], results: [I32] },
      constant(DATA).concat(constant(BIG), call(0), DROP_ERRNO),
      BIG,
    ),
  },
  {
    name: "a read of 1 GiB from /dev/zero",
    shape: run(
      { name: "fd_read", ...list },
      constant(0).concat(LISTED, constant(COUNT), call(0), expected(HUGE)),
      HUGE,
    ),
    script: "/work/h </dev/zero",
  },
  {
    name: "a read of 1 GiB from a file with holes",
    shape: run(
      { name: "fd_read", ...list },
      constant(0).concat(LISTED, constant(COUNT), call(0), expected(HUGE)),
      HUGE,
    ),
    script: "/work/h </work/holes",
  },
  {
    name: "the same with a place",
    shape: run(
      { name: "fd_pread", ...placed },
      constant(0).concat(LISTED, wide(0n), constant(COUNT), call(0), expected(HUGE)),
      HUGE,
    ),
    script: "/work/h </work/holes",
  },
]
test("a function with too many locals is refused, unless it is in a program of the system image", () => {
  const most = build({ functions: [withLocals(MOST_LOCALS)] })
  const more = build({ functions: [withLocals(MOST_LOCALS + 1)] })
  expect(() => prepare(most, false, true)).not.toThrow()
  expect(() => prepare(more, false, true)).toThrow("too many locals")
  expect(() => prepare(more)).not.toThrow()
})
/** How often the event loop turned while `work` was not done. Everything else in this Worker runs in such turns. */
async function turnsDuring<T>(
  work: Promise<T>,
): Promise<{ readonly turns: number; readonly result: T }> {
  let isDone = false
  let turns = 0
  const count = (): void => {
    turns++
    if (!isDone) setTimeout(count, 1)
  }
  count()
  const result = await work
  isDone = true
  return { turns, result }
}
let started: Promise<SuspendHost> | undefined
/**
 * One kernel for all tests here. It keeps what its last program had until it runs another one, also a memory of 1 GiB. With a
 * kernel for each test, those of all tests would be there at once.
 */
const theKernel = (): Promise<SuspendHost> => (started ??= bootReleased())
// A memory of 1 GiB is gone only once it is collected.
afterEach(() => Bun.gc(true))
for (const { name, shape, script = "/work/h" } of LONG)
  testReleased(
    `${name} is whole, and others have their turns`,
    async () => {
      const host = await theKernel()
      host.files.makeDirs("/work")
      await host.files.put(
        "/work/h",
        new Uint8Array(build({ functions: [{ code: [], export: "_start" }] })),
        0o755,
      )
      const holes = host.files.open(1, "/work/holes", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
      host.files.truncate(holes, HUGE)
      host.files.close(holes)
      // What a run without the long call takes, at best: a busy machine adds turns to each of them.
      const idle: number[] = []
      for (let i = 0; i < 5; i++) idle.push((await turnsDuring(sh(host, script))).turns)
      await host.files.put("/work/i", build(shape), 0o755)
      const { turns, result } = await turnsDuring(sh(host, script.replace("/work/h", "/work/i")))
      expect(result).toMatchObject({ status: 0, err: "" })
      expect(turns - Math.min(...idle)).toBeGreaterThan(8)
    },
    30_000,
  )

testReleased(
  "a write whose second piece is outside the memory says what it wrote, and the next one is whole",
  async () => {
    const host = await theKernel()
    host.files.makeDirs("/work")
    const write = (at: number, count: number): number[] =>
      constant(1).concat(constant(at), constant(count), constant(COUNT), call(0))
    const shape = run(
      { name: "fd_write", ...list },
      write(0, 2).concat(expected(3), write(32, 1), expected(5)),
      MIB,
      [48, 3, 0x7fff_0000, 9, 0, 0, 0, 0, 48, 5, 0, 0, 0x6463_6261, 0x65],
    )
    await host.files.put("/work/h", build(shape), 0o755)
    expect(await sh(host, "/work/h >/work/out; echo $?; cat /work/out")).toMatchObject({
      out: "0\nabcabcde",
    })
    // A pipe gets all pieces or none, as from `writev` in Linux when an address is outside.
    expect(await sh(host, "/work/h | cat")).toMatchObject({ out: "" })
  },
)
