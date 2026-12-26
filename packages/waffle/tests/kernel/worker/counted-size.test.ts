/**
 * A memory can have more pages than its program counts: a larger program had it before, the program itself was larger in an
 * earlier run, or it was made larger ahead. For the kernel it ends where the program says, and what comes in there is zero.
 */
import { expect } from "bun:test"
import { EFAULT } from "../../../kernel/abi/wire.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import { I32, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { bootReleased } from "../check.ts"
import { testInRust, testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { build, call, constant, DROP, global, type Shape } from "./module.ts"

const PREVIEW_1 = "wasi_snapshot_preview1"
const [WRITE, RANDOM, MASK, EXIT] = [0, 1, 2, 3].map(call) as [
  number[],
  number[],
  number[],
  number[],
]
const IMPORTS = [
  { module: PREVIEW_1, name: "fd_write", params: [I32, I32, I32, I32], results: [I32] },
  { module: PREVIEW_1, name: "random_get", params: [I32, I32], results: [I32] },
  { module: "runtime_proc", name: "signal_mask", params: [I32, I32, I32], results: [I32] },
  { module: PREVIEW_1, name: "proc_exit", params: [I32], results: [] },
]
const PAGE = 65536
const STDOUT = 1
const FIRST_PAGES = 2
/** Behind that end, where a larger program had something. */
const FURTHER = 64
const LOAD = [Op.I32_LOAD8_U, 0, 0]
const STORE = [0x3a, 0, 0]
const [END, RIGHT] = [0, 1]

/** So many bytes behind the first end of the program, or before it. */
const at = (bytes: number): number[] => [Op.GLOBAL_GET, END].concat(constant(bytes), Op.I32_ADD)
const is = (code: readonly number[], answer: number): number[] =>
  code.concat(constant(answer), Op.I32_EQ)
/** Looks at the signal mask, which a core in Rust answers by itself, and puts it there. */
const mask = (to: number): number[] => constant(0).concat(constant(0), at(to), MASK)
const random = (to: number, bytes: number): number[] => at(to).concat(constant(bytes), RANDOM)
const list = constant(STDOUT).concat(at(-4), constant(1), constant(0), WRITE)

/** Each has to be true. The program's status has a bit for each that is. */
const BEFORE = [is(mask(-7), -EFAULT), is(mask(-8), 0), is(list, EFAULT), is(random(-1, 2), EFAULT)]
const AFTER = [
  is(at(0).concat(LOAD, at(FURTHER), LOAD, Op.I32_OR), 0),
  is(mask(PAGE - 8), 0),
  is(random(-4, 8), 0),
  is(random(PAGE - 4, 8), EFAULT),
]
const ALL_RIGHT = (1 << (BEFORE.length + AFTER.length)) - 1
const noted = (checks: readonly (readonly number[])[], first: number): number[] =>
  checks.flatMap((check, i) =>
    check.concat(
      Op.IF,
      VOID,
      [Op.GLOBAL_GET, RIGHT],
      constant(1 << (first + i)),
      Op.I32_OR,
      [Op.GLOBAL_SET, RIGHT],
      Op.END,
    ),
  )
const grow = (pages: number): number[] => constant(pages).concat(Op.MEMORY_GROW, 0, DROP)
/** Grows by `first` pages, and later by one more. */
const asks = (first = 0): Shape => ({
  imports: IMPORTS,
  globals: [global(0), global(0)],
  pages: FIRST_PAGES,
  functions: [
    {
      export: "_start",
      code: grow(first).concat(
        [Op.MEMORY_SIZE, 0],
        constant(16),
        [Op.I32_SHL, Op.GLOBAL_SET, END],
        noted(BEFORE, 0),
        grow(1),
        noted(AFTER, BEFORE.length),
        [Op.GLOBAL_GET, RIGHT],
        EXIT,
      ),
    },
  ],
})
/** Writes behind the first end of the others, and does `then`. */
const marks = (pages: number, then: readonly number[] = []): Shape => ({
  pages,
  functions: [
    {
      export: "_start",
      code: [0, FURTHER]
        .flatMap((further) => constant(FIRST_PAGES * PAGE + further).concat(constant(1), STORE))
        .concat(then),
    },
  ],
})
/** The second one has fewer pages than that. In the memory of the first one, its write does not trap. */
const [LARGE, STRAY] = [marks(30), marks(FIRST_PAGES)]
/** Goes on as `/work/asks` after that. */
const [REQUEST, NAMES, PATH] = [64, 96, 128]
const words = (...values: readonly number[]): Uint8Array =>
  new Uint8Array(new Uint32Array(values).buffer)
const BECOMES: Shape = {
  ...marks(FIRST_PAGES, constant(REQUEST).concat(constant(12), call(0), DROP)),
  imports: [{ module: "runtime_proc", name: "exec", params: [I32, I32], results: [I32] }],
  data: [
    { at: REQUEST, bytes: words(PATH, NAMES, NAMES + 8) },
    { at: NAMES, bytes: words(PATH, 0, 0) },
    { at: PATH, bytes: new TextEncoder().encode("/work/asks\0") },
  ],
}

/** So many memories are made before one is handed on. */
const SEVEN = 7
async function boot(shapes: Readonly<Record<string, Shape>>, own = SEVEN) {
  const host = await bootReleased({
    checked: true,
    kept: { slots: 12, pages: 480, grown: 32, own },
  })
  const { root } = await sceneOf(host)
  root.mkdir("/work")
  for (const [name, shape] of Object.entries(shapes)) root.put(`/work/${name}`, build(shape), 0o755)
  return host
}

// Only that core hands memories on.
testInRust("a program in the memory of a larger one ends where it says", async () => {
  const host = await boot({ large: LARGE, asks: asks() }, 0)
  await sh(host, "/work/large")
  const { passedOn } = host.slots.counts
  expect(await sh(host, "/work/asks")).toMatchObject({ status: ALL_RIGHT, err: "" })
  expect(host.slots.counts).toMatchObject({ passedOn: passedOn + 1, wrong: [] })
})
/** What runs, and how many memories it hands on. An exec gets the next one before the last is gone, so that isn't the same. */
const NEXT: Readonly<Record<string, readonly [string, number]>> = {
  "the next one begins": ["/work/stray; /work/asks", 2],
  "another process goes on as the next one": ["/work/stray; exec /work/asks", 2],
  "its process goes on as another one": ["/work/becomes", 1],
}
for (const [when, [script, handedOn]] of Object.entries(NEXT))
  testInRust(`what a program wrote behind its end is gone when ${when}`, async () => {
    const host = await boot({ large: LARGE, stray: STRAY, becomes: BECOMES, asks: asks() }, 0)
    await sh(host, "/work/large")
    const { passedOn } = host.slots.counts
    expect(await sh(host, script)).toMatchObject({ status: ALL_RIGHT, err: "" })
    expect(host.slots.counts).toMatchObject({ passedOn: passedOn + handedOn, wrong: [] })
  })
testReleased("one that was larger in an earlier run does too", async () => {
  const host = await boot({ asks: asks() })
  for (const reused of [0, 1]) {
    const before = host.slots.counts.reused
    expect(await sh(host, "/work/asks")).toMatchObject({ status: ALL_RIGHT, err: "" })
    // The shell is one of them from the second time on.
    expect(host.slots.counts.reused - before).toBe(2 * reused)
  }
  expect(host.slots.counts.wrong).toEqual([])
})
testReleased("one whose memory was made larger ahead does too", async () => {
  const host = await boot({ asks: asks(10) })
  expect(await sh(host, "/work/asks")).toMatchObject({ status: ALL_RIGHT, err: "" })
})
