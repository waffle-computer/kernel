/**
 * A second module of the kernel on the same tables, `crates/kernel/checks`: it repairs what the first one and TypeScript left
 * half done, and writes a text. In a process: `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/second-module.ts`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { repair, STOPS, stopEverywhere } from "../../../../../lab/combined/core/stops.ts"
import { chooseCore, memories } from "../../../../../lab/core-rust/version.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { Answer, Caller } from "../../../kernel/core/shared-numbers.ts"
import { addressesOf, areaOf } from "../../../kernel/core/tables.ts"
import { coreFile, G, Head, P } from "../core.ts"
import { broken, OTHER, stopClock, WORKER, type World } from "../world.ts"

interface Checks {
  /** How many words it put back, or minus the number of a finished change. */
  settle(): number
  stop_half_way(worker: number, at: number, value: number): void
  processes(caller: number): bigint
}
const WORD_BYTES = 4
const ANSWER_SHIFT = 32n

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
const module = await WebAssembly.compile(await coreFile("plain/checks.wasm"))
const known = new WeakMap<SharedArrayBuffer, Checks>()
function checksOf({ kernel: { memory }, at }: World): Checks {
  const made = known.get(memory)
  if (made) return made
  const tables = memories.get(memory)!
  const nothing = (): void => {}
  const host = { now: () => Date.now(), woken: nothing, notes: nothing }
  const { exports } = new WebAssembly.Instance(module, {
    kernel: { memory: tables },
    at: addressesOf(tables, at),
    host,
  })
  const checks = exports as unknown as Checks
  known.set(memory, checks)
  return checks
}

const wrong: string[] = []
const equal = (what: string, got: unknown, want: unknown): void => {
  if (got !== want) wrong.push(`${what}: ${String(got)} instead of ${String(want)}`)
}

/** Wherever a Worker stops in the middle of a call, this module repairs the tables, and nobody else had to. */
let [undone, finished] = [0, 0]
repair.with = (judge) => {
  const count = checksOf(judge).settle()
  if (count > 0) undone++
  if (count < 0) finished++
  equal("words that are left to undo", judge.files.mend(), 0)
}
const { steps, bad } = stopEverywhere(STOPS)
wrong.push(...bad)
if (undone === 0 || finished === 0) wrong.push(`it undid ${undone} changes and finished ${finished}`)

/** It ends with the lock and a change of its own, and TypeScript repairs that. */
{
  const h = new Hand(false)
  const { kernel, words, at } = h.world
  const before = words[G.Demand]
  let hasTrapped = false
  try {
    checksOf(h.world).stop_half_way(OTHER, G.Demand * WORD_BYTES, 77)
  } catch (error) {
    hasTrapped = error instanceof WebAssembly.RuntimeError
  }
  equal("a trap", hasTrapped, true)
  equal("the lock is with", words[at.base + Head.LOCK], OTHER + 1)
  equal("the word meanwhile", words[G.Demand], 77)
  h.world.files.lock.takeOver()
  h.world.files.mend()
  h.world.files.lock.drop()
  equal("the word after the repair", words[G.Demand], before)
  kernel.update(() => {})
  equal("the tables", broken(h.world).join(), "")
}
/** All processes as lines, from one moment. */
{
  const h = new Hand(false)
  const { kernel, tasks, words, at } = h.world
  const packed = checksOf(h.world).processes(h.task.slot | (WORKER << Caller.SLOT_BITS))
  const bytes = Number(BigInt.asUintN(32, packed))
  equal("the answer", Number(packed >> ANSWER_SHIFT), Answer.DONE)
  const stage = areaOf(memories.get(kernel.memory)!, at, WORKER).slice(AREA.STAGE, AREA.STAGE + bytes)
  const parentOf = (slot: number): number => kernel.proc(slot, P.Parent) >>> 0
  const lines = tasks.map(({ slot, pid }) => `process ${pid} of the parent in row ${parentOf(slot)}\n`)
  equal("the text", new TextDecoder().decode(stage), lines.join(""))
  equal("the lock", words[at.base + Head.LOCK], 0)
}
console.log(
  wrong.length === 0
    ? `ok: stopped ${steps} times, undid ${undone} changes and finished ${finished}`
    : `WRONG\n${wrong.slice(0, 40).join("\n")}`,
)
process.exit(wrong.length === 0 ? 0 : 1)
