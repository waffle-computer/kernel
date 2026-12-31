/** A program with threads for which there is no memory: nothing of it runs or stays, and the next one gets what another one has left. */
import { countsOf as resourceCounts } from "../audit/counts.ts"
import { createHost } from "../processes.ts"
import { afterEach, expect, spyOn } from "bun:test"
import { DASH, sh, type Terminal } from "./driver.ts"
import { reservedFor } from "../../../kernel/worker/settled.ts"
import { PROGRAM_MAX_MEMORY_PAGES as USUAL } from "../../../memory/shared-memory-limits.ts"
import { bootReleased } from "../check.ts"
import { brokenRules } from "../audit/rules.ts"
import type { WorkerKernel as Kernel } from "../../../kernel/worker/task/binding.ts"
import { MAX_MEMORIES, MemoryState, NONE } from "../../../kernel/tables/layout.ts"
import { giveMemory } from "../given-memory.ts"
import { testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { OTHER } from "../world.ts"
import { limitMemories } from "./fork-scene.ts"
import { printsOnce, spawnsLater } from "./threaded.ts"

const BASH = "/usr/bin/bash"
const PROGRAM = "/work/prints"
/** All that `PROGRAM` prints, which it does before anything else. */
const PRINTED = "a\n"
/** A shell goes on as the program, or starts it and waits. */
const BECOMES = [DASH, "-c", `exec ${PROGRAM}`]
const STARTS = [BASH, "-c", `${PROGRAM}; echo "status $?"`]
/** The shell has heard that there is no memory. */
const NOT_STARTED = 126
const RETURN = Uint8Array.of(13)
const LOOK_MS = 1

const ends: (() => void)[] = []
afterEach(() => {
  for (const end of ends.splice(0)) end()
})
/** How many instances of programs with threads are made from now on. */
function countInstances(): () => number {
  const Real = WebAssembly.Instance
  let made = 0
  const instance = spyOn(WebAssembly, "Instance").mockImplementation(((
    module: WebAssembly.Module,
    imports?: WebAssembly.Imports,
  ) => {
    if (WebAssembly.Module.exports(module).some(({ name }) => name === "wasi_thread_start")) made++
    return new Real(module, imports)
  }) as never)
  ends.push(() => instance.mockRestore())
  return () => made
}
/** Other programs have all the shared memories that there may be, but one. */
function fillTable(kernel: Kernel): void {
  for (let number = 1; number < MAX_MEMORIES; number++)
    expect(giveMemory(kernel, createHost(kernel, OTHER), USUAL)).not.toBe(NONE)
}
const rowsOf = (kernel: Kernel) =>
  Array.from({ length: MAX_MEMORIES }, (_, number) => kernel.memoryAt(number))
const used = (kernel: Kernel): number =>
  rowsOf(kernel).filter(({ state }) => state === MemoryState.Used).length
/** All that programs count for. What the Worker only keeps for the next ones goes first. */
function countsOf(kernel: Kernel): unknown {
  kernel.onStarving?.(false)
  return {
    rows: rowsOf(kernel),
    own: kernel.memoryHeld(),
    left: kernel.memoryLeft(reservedFor(0)),
    ...resourceCounts(kernel),
  }
}
const LIMITS: readonly (readonly [string, (kernel: Kernel) => void])[] = [
  ["the page has no room for its memory", (kernel) => limitMemories(kernel, reservedFor(USUAL))],
  ["there are as many memories as there can be", fillTable],
]
testReleased.each(LIMITS)("when %s, it never begins, and the next one does", async (_, fill) => {
  const host = await bootReleased()
  const { root, kernel: beside } = await sceneOf(host)
  const { kernel } = host
  root.mkdir("/work")
  root.put("/work/waits", spawnsLater, 0o755)
  root.put(PROGRAM, printsOnce, 0o755)
  fill(beside)
  const before = used(kernel)
  // It waits at a terminal, so that nothing else changes what counts.
  let keys: Terminal | undefined
  const terminal = { rows: 24, columns: 80, onReady: (own: Terminal) => void (keys = own) }
  const other = sh(host, "exec ./waits", { terminal })
  while (used(kernel) === before) await Bun.sleep(LOOK_MS)

  const made = countInstances()
  const counts = countsOf(kernel)
  const became = await sh(host, "", { argv: BECOMES })
  expect(became).toMatchObject({ status: NOT_STARTED, out: "" })
  expect(became.err).toEndWith(`${PROGRAM}: Out of memory\n`)
  expect(countsOf(kernel)).toEqual(counts)
  const started = await sh(host, "", { argv: STARTS })
  expect(started).toMatchObject({ status: 0, out: `status ${NOT_STARTED}\n` })
  expect(started.err).toEndWith(`${PROGRAM}: Out of memory\n`)
  expect(countsOf(kernel)).toEqual(counts)
  expect(made()).toBe(0)

  keys!.type(RETURN)
  expect((await other).status).toBe(0)
  const next = await sh(host, "", { argv: STARTS })
  expect(next).toMatchObject({ status: 0, out: `${PRINTED}status 0\n`, err: "" })
  expect(await sh(host, "", { argv: BECOMES })).toMatchObject({ status: 0, out: PRINTED, err: "" })
  expect(made()).toBeGreaterThan(0)
  expect(brokenRules(kernel, host.files)).toEqual([])
})
