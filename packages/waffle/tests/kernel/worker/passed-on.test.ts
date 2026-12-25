/**
 * Once a Worker has seven memories, that of a program that has run only once goes to the next new program. Only when memories
 * come from outside.
 */
import { expect } from "bun:test"
import { rewriteInterruptsOwned } from "../../../interrupt/rewriter-internal.ts"
import { compile } from "../../../kernel/worker/compile.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import { MEMORY } from "../../../kernel/worker/memory-budget.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { undone } from "../../../kernel/worker/undo.ts"
import { bootReleased, bootWith } from "../check.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { build, call, constant } from "./module.ts"

const admission = { admitter: async () => rewriteInterruptsOwned, outside: true }
const boot = (more: Parameters<typeof bootReleased>[0] = {}) =>
  bootReleased({
    checked: true,
    compile: (id, source, checked, signal) => compile(id, source, admission, checked, signal),
    ...more,
  })
/** So many memories are made before one is handed on. */
const keeping = (own: number) => ({ kept: { slots: 12, pages: 480, grown: 32, own } })
type Host = Awaited<ReturnType<typeof boot>>
/** Runs it, and says how many memories were made and how many were passed on meanwhile. */
async function memories(host: Host, script: string): Promise<{ made: number; passedOn: number }> {
  const before = { ...host.slots.counts }
  expect(await sh(host, script)).toMatchObject({ status: 0, err: "" })
  const { made, passedOn, wrong } = host.slots.counts
  // The build of a released program leaves out what shows its globals, so only its memory is compared here. The list takes no
  // more than twenty lines.
  expect(wrong.splice(0).filter((line) => !line.endsWith("no globals to compare"))).toEqual([])
  const passed = passedOn - before.passedOn
  return { made: made - before.made - passed, passedOn: passed }
}
const SIX = "cat /dev/null; seq 1; head /dev/null; tail /dev/null; sort /dev/null; wc /dev/null"

testReleased("the eighth program begins in the memory of the first that has ended", async () => {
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
testReleased("a program that comes back takes nobody's memory, and keeps its own", async () => {
  const host = await boot(keeping(2))
  expect(await memories(host, "cat /dev/null")).toEqual({ made: 2, passedOn: 0 })
  expect(await memories(host, "seq 1")).toEqual({ made: 0, passedOn: 1 })
  // `seq` has run only once, and has the memory of `cat`.
  expect(await memories(host, "cat /dev/null")).toEqual({ made: 1, passedOn: 0 })
  expect(await memories(host, "seq 1; cat /dev/null")).toEqual({ made: 0, passedOn: 0 })
})
testReleased("a script with few programs makes each of them once", async () => {
  const host = await boot()
  const loop = "for i in 1 2 3; do clear; echo a | cat; seq 1; echo b | wc -c; done"
  expect(await memories(host, loop)).toEqual({ made: 5, passedOn: 0 })
  expect(await memories(host, loop)).toEqual({ made: 0, passedOn: 0 })
})

testReleased("a program that runs again has the globals of one that never ran", async () => {
  // As it was before its build packed it. This kernel prepares it, and then its globals can be seen.
  const source = undone(await Bun.file(`${RELEASE}/bash.wasm`).bytes())
  const row = { id: "bash", path: "/usr/bin/bash", aliases: [] }
  const host = await bootWith([row], () => source, undefined, { checked: true })
  const script = "f() { echo $1 $(echo b); }; f a"
  for (let time = 0; time < 2; time++)
    expect(await sh(host, script, { argv: [row.path, "-c", script] })).toMatchObject({
      out: "a b\n",
      status: 0,
    })
  const { checked, reused, wrong } = host.slots.counts
  expect(wrong).toEqual([])
  expect(checked).toBeGreaterThan(0)
  expect(reused).toBeGreaterThan(0)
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
  await host.files.put("/tmp/program", program, 0o755)
  expect(await sh(host, "exec /tmp/program")).toMatchObject({ status: 7, err: "" })
  isRight(host)
})
