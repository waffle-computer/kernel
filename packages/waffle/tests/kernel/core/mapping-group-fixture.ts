/** One process in a memory, and a second member in another Worker, with calls that can be cut short at each store.
 * LAB_CORE=rust or rust-checked. */
import { strictEqual as equal } from "node:assert"
import {
  MemoryMap,
  MemoryObject,
  MemoryObjectKind,
  MemoryPart,
} from "../../../kernel/core/regions.ts"
import { Answer, SpawnHow, Step } from "../../../kernel/core/shared-numbers.ts"
import { CORE_FILE } from "../../../kernel/core/source.ts"
import { M, P, HOME } from "../../../kernel/tables/layout.ts"
import { buildOf, Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { actor, BIG, copy, COPY, FILE, file, INITIAL, LAST_PAGE, makeProcess, PAGE, part, RECIPIENTS, rights, State } from "./mapping-table.ts"
import { PART } from "./refusal-cases.ts"
import { OTHER } from "../workers.ts"
import { memoryWord } from "./memory-groups/table.ts"
import { FIRST, halvesOf, NOW, SECOND, Workers } from "./memory-groups/workers.ts"

const core = coreNamed(process.env.LAB_CORE)
if (core === Core.TYPESCRIPT) throw new Error("mapped groups require a Rust core")
const code = await WebAssembly.compile(await buildOf(core, coreFile)(CORE_FILE))
export const isChecked = core === Core.CHECKED

/** What a thread says of itself while it is counted in a turn. */
export const Side = { Out: 0, Even: 1, Odd: 2 } as const
const MOST_STORES = 5_000

export type Calls = ReturnType<typeof actor>["calls"] & {
  mapping_wait(caller: number, how: number): bigint
  mapping_split(caller: number, to: number): number
  prepare_exec(caller: number): number
}
export const actorOf = (workers: Workers, slot: number, worker: number) => {
  const known = actor(workers, slot, worker)
  return { ...known, calls: known.calls as unknown as Calls }
}

/** One process in a memory of its own, with or without a mapping. */
export function scene(isMapped = false) {
  const workers = new Workers(code)
  const { words } = workers
  makeProcess(workers, HOME, FIRST)
  const memory = workers.giveMemory(HOME, 16)
  const base = memoryWord(memory, M.State)
  words[base + M.Turn] = INITIAL
  if (isMapped) mapOne(workers, memory)
  const home = actorOf(workers, HOME, FIRST)
  const counts = () => [words[base + M.In]!, words[base + M.InNext]!]
  return { workers, words, memory, base, ...home, counts }
}
function mapOne({ words }: Workers, memory: number): void {
  const longs = new BigUint64Array(words.buffer)
  words[memoryWord(memory, M.Maps)] = COPY
  words[file + MemoryObject.Kind] = MemoryObjectKind.File
  words[file + MemoryObject.Parts] = PART
  words[file + MemoryObject.Writers] = 1
  words[part + MemoryPart.Kind] = MemoryObjectKind.Part
  words[part + MemoryPart.OfFile] = FILE
  words[part + MemoryPart.Pieces] = 4
  words[part + MemoryPart.Maps] = COPY
  words[part + MemoryPart.State] = State.Full
  words[part + MemoryPart.Known] = RECIPIENTS
  longs[(part + MemoryPart.Brings) / 2] = BIG
  words[copy + MemoryMap.Part] = PART
  words[copy + MemoryMap.Memory] = memory + 1
  words[copy + MemoryMap.Address] = LAST_PAGE
  words[copy + MemoryMap.Twin] = PAGE
  words[copy + MemoryMap.Count] = 1
  words[copy + MemoryMap.Flags] = rights
}

/** The same with a second member in the other Worker. */
export function group(isMapped = false) {
  const first = scene(isMapped)
  const { workers, calls, caller, memory } = first
  equal(calls.open_group(caller), 0)
  const slot = calls.spawn_child(caller, NOW, SpawnHow.SHARES_MEMORY, 0, 0, 0)
  equal(slot, OTHER)
  workers.put(OTHER, P.Worker, SECOND)
  const other = actorOf(workers, OTHER, SECOND)
  equal(other.calls.learn_memory(other.caller, memory), 0)
  return { ...first, other }
}

/** Somebody who writes for the process, and is no Worker of the kernel. */
export function runnerOf(workers: Workers, slot: number): number {
  const [calls, caller] = workers.by(slot)
  const [answer, runner] = halvesOf(calls.new_runner(caller))
  equal(answer, Answer.DONE)
  equal(calls.place_pages(caller, runner, 1) > 0, true)
  return runner
}

/** Stops `act` before each of its stores in turn, on the same tables. `check` looks at what the page has repaired. */
export function everyStop(
  workers: Workers,
  who: number,
  act: () => void,
  check: (step: number) => void,
): number {
  if (!isChecked) return 0
  const before = workers.save()
  for (let step = 0; step < MOST_STORES; step++) {
    workers.restore(before)
    if (!workers.stopAt(step, act)) {
      workers.restore(before)
      return step
    }
    workers.repair(who)
    check(step)
  }
  throw new Error("it never ends")
}

export const said = (calls: Calls, caller: number, how = 0): readonly [number, number] =>
  halvesOf(calls.mapping_wait(caller, how))
/** The caller has to wait, until its wake word isn't this. */
export function asleep(calls: Calls, caller: number): number {
  const [answer, seen] = said(calls, caller)
  equal(answer, Answer.NOT_YET)
  return seen
}

/**
 * Whether the first member sleeps on although it may map. A wake that is due comes with the next call of whoever owes it, whatever
 * that call is about.
 */
export function isLeftAsleep(workers: Workers, seen: number): boolean {
  const [calls, caller] = workers.by(HOME)
  if (said(calls as unknown as Calls, caller, Step.AGAIN)[0] !== Answer.DONE) return false
  const [page, agent] = workers.page
  equal(halvesOf(page.new_runner(agent))[0], Answer.DONE)
  return workers.of(HOME, P.Wake) === seen
}
/** Nothing has changed after a refusal, but for hints. */
export function refuses(workers: Workers, call: () => number, errno: number): void {
  const before = workers.save()
  equal(call(), -errno)
  equal(workers.isAs(before), true)
}

/** Each says how many stores were cut, when it cuts any. */
export function check(cases: Readonly<Record<string, () => number | void>>): void {
  let wrong = 0
  for (const [name, run] of Object.entries(cases)) {
    try {
      const steps = run()
      if (isChecked && steps === 0) throw new Error("it was never cut short")
      console.log(steps === undefined ? `ok: ${name}` : `ok: ${name}, ${steps} stores`)
    } catch (error) {
      wrong++
      console.log(`WRONG: ${name}: ${String(error).split("\n").slice(0, 12).join(" ")}`)
    }
  }
  process.exitCode = wrong === 0 ? 0 : 1
}
