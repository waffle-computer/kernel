/**
 * Once a Worker has seven memories, that of a program that has run only once goes to the next new program. Only with the core
 * in Rust.
 */
import { expect } from "bun:test"
import { sh } from "../../../kernel/worker/driver.ts"
import { MEMORY } from "../../../kernel/worker/memory-budget.ts"
import { I32, Misc, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { bootReleased, bootWith, releasedPrograms } from "../check.ts"
import { RELEASE } from "../places.ts"
import { testInRust, testInTypeScript, testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { build, call, constant, DROP } from "./module.ts"

/** A child has its parent's memory for as long as it likes. After a time the parent would get another one, and that would be counted. */
const NO_LIMIT = {
  sliceMs: Infinity,
  lentSliceMs: Infinity,
  sharedSliceMs: Infinity,
  wakeSliceMs: Infinity,
}
const boot = (more: Parameters<typeof bootReleased>[0] = {}) =>
  bootReleased({ ...NO_LIMIT, checked: true, ...more })
/** So many memories are made before one is handed on. */
const keeping = (own: number) => ({ kept: { slots: 12, pages: 480, grown: 32, own } })
type Host = Awaited<ReturnType<typeof boot>>
/** Runs it, and says how many memories were made and how many were passed on meanwhile. */
async function memories(host: Host, script: string): Promise<{ made: number; passedOn: number }> {
  const before = { ...host.slots.counts }
  expect(await sh(host, script)).toMatchObject({ status: 0, err: "" })
  const { made, passedOn, wrong } = host.slots.counts
  expect(wrong).toEqual([])
  const passed = passedOn - before.passedOn
  return { made: made - before.made - passed, passedOn: passed }
}
const SIX = "cat /dev/null; seq 1; head /dev/null; tail /dev/null; sort /dev/null; wc /dev/null"

testInRust("the eighth program begins in the memory of the first that has ended", async () => {
  const host = await boot()
  expect(await memories(host, SIX)).toEqual({ made: 7, passedOn: 0 })
  // `bash` needs more than `cat` had, and that is counted as well. The script itself runs in `dash`.
  expect(await memories(host, "bash -c 'echo hello'")).toEqual({ made: 0, passedOn: 1 })
  expect(host.slots.counts.dropped).toBe(0)
  expect(host.slots.counts.checked).toBeGreaterThan(0)
  host.slots.makeRoom()
  expect(host.kernel.memoryHeld()).toBe(0)
  expect(host.kernel.audit()).toEqual([])
  // The Worker has none now, so the next ones make theirs.
  expect(await memories(host, "clear")).toEqual({ made: 2, passedOn: 0 })
})
testInTypeScript("each program has a memory of its own", async () => {
  const host = await boot(keeping(2))
  expect(await memories(host, SIX)).toEqual({ made: 7, passedOn: 0 })
})
testInRust("a program that comes back takes nobody's memory, and keeps its own", async () => {
  const host = await boot(keeping(2))
  expect(await memories(host, "cat /dev/null")).toEqual({ made: 2, passedOn: 0 })
  expect(await memories(host, "seq 1")).toEqual({ made: 0, passedOn: 1 })
  // `seq` has run only once, and has the memory of `cat`.
  expect(await memories(host, "cat /dev/null")).toEqual({ made: 1, passedOn: 0 })
  expect(await memories(host, "seq 1; cat /dev/null")).toEqual({ made: 0, passedOn: 0 })
})

/** The most pages that each third program may have. */
const MOSTS = [undefined, 40, 60]
const PROGRAMS = 12
const LOAD = [0x28, 2, 0]
const [AT, NEXT, SIZE] = [
  [Op.LOCAL_GET, 0],
  [Op.LOCAL_SET, 0],
  [Op.MEMORY_SIZE, 0].concat(constant(16), Op.I32_SHL),
]
/** Traps unless all from the address in the local to the end of the memory is zero. */
const EMPTY = [Op.LOOP, VOID].concat(
  AT,
  LOAD,
  [Op.IF, VOID, Op.UNREACHABLE, Op.END],
  AT,
  constant(4),
  Op.I32_ADD,
  NEXT,
  AT,
  SIZE,
  Op.I32_LT_U,
  [Op.BR_IF, 0, Op.END],
)
const FILL = constant(0).concat(constant(0x55), SIZE, Op.MISC, Misc.MEMORY_FILL, 0)
/** Grows, looks for what somebody else has left, and leaves a full memory. Every other one has data, where the next one has none. */
function untidy(number: number): Uint8Array<ArrayBuffer> {
  const data = number % 2 === 0 ? [] : [{ at: 0, bytes: new Uint8Array(1024).fill(9) }]
  const start = constant(data.length * 1024).concat(NEXT)
  const grow = constant(1 + (number % 4)).concat(Op.MEMORY_GROW, 0, DROP)
  return build({
    functions: [{ locals: [I32], export: "_start", code: start.concat(grow, EMPTY, FILL) }],
    pages: 3 + ((number * 7) % 9),
    most: MOSTS[number % MOSTS.length],
    data,
  })
}
for (const checked of [true, false])
  testInRust(
    `a memory is as empty as a new one, and has the right maximum, ${checked ? "compared with a new one" : "as in a page"}`,
    async () => {
      const files = new Map(Array.from({ length: PROGRAMS }, (_, i) => [`untidy${i}`, untidy(i)]))
      const ids = Array.from(files.keys())
      const rows = ids.map((id) => ({ id, path: `/usr/bin/${id}`, aliases: [] }))
      const host = await bootWith(
        (await releasedPrograms(RELEASE)).concat(rows),
        (id) => files.get(id) ?? `${RELEASE}/${id}.wasm`,
        undefined,
        { checked, ...keeping(0) },
      )
      // While one is compiled, the Worker has the time to clean up. So all are compiled before the first one runs.
      for (const id of ids) await host.preload(id)
      // The shell and the first one with each maximum have memories of their own.
      expect(await memories(host, ids.join(" && "))).toEqual({
        made: 1 + MOSTS.length,
        passedOn: PROGRAMS - MOSTS.length,
      })
      expect(host.kernel.memoryHeld()).toBe(host.slots.held)
      host.slots.makeRoom()
      expect(host.kernel.memoryHeld()).toBe(0)
      expect(host.kernel.audit()).toEqual([])
    },
  )
testReleased("a script with few programs makes each of them once", async () => {
  const host = await boot()
  const loop = "for i in 1 2 3; do clear; echo a | cat; seq 1; echo b | wc -c; done"
  expect(await memories(host, loop)).toEqual({ made: 5, passedOn: 0 })
  expect(await memories(host, loop)).toEqual({ made: 0, passedOn: 0 })
})

/** What the memories of seven programs that have ended take is all that there is. */
async function full(): Promise<Host> {
  const memory = { ...MEMORY, spare: 0 }
  const host = await boot({ memory })
  expect(await memories(host, SIX)).toEqual({ made: 7, passedOn: 0 })
  expect(host.counters.starved).toBe(0)
  memory.pages = host.kernel.memoryHeld()
  return host
}
function isRight({ kernel, slots, counters }: Host): void {
  expect(counters.starved).toBeGreaterThan(0)
  expect(kernel.memoryHeld()).toBe(slots.held)
  expect(kernel.audit()).toEqual([])
}
testReleased("memories that wait for the next program go before a start fails", async () => {
  const host = await full()
  // `cat` left less than `bash` needs, and there is no more.
  expect(await sh(host, "exec bash -c 'echo hello'")).toMatchObject({
    status: 0,
    out: "hello\n",
    err: "",
  })
  isRight(host)
})
const EXIT = { module: "wasi_snapshot_preview1", name: "proc_exit", params: [I32], results: [] }
testReleased("they go before the file of a program is too large to read", async () => {
  const host = await full()
  const program = build({
    imports: [EXIT],
    functions: [{ code: constant(7).concat(call(0)), export: "_start" }],
    customs: [["filler", new Uint8Array(1 << 22)]],
  })
  const { root } = await sceneOf(host)
  root.put("/tmp/program", program, 0o755)
  expect(await sh(host, "exec /tmp/program")).toMatchObject({ status: 7, err: "" })
  isRight(host)
})
