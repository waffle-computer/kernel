/** A thread says of itself whether it is counted in a turn, so its 1 goes back once, whoever is cut short and wherever. And a first
 * mapping in the memory of a group waits for the last one that may still write there. LAB_CORE=rust or rust-checked. */
import { deepStrictEqual as same, notStrictEqual as different, strictEqual as equal } from "node:assert"
import {
  MemoryMap,
  MemoryObject,
  MemoryObjectKind,
  MemoryPart,
} from "../../../kernel/core/regions.ts"
import { Answer, SpawnHow, Step } from "../../../kernel/core/shared-numbers.ts"
import { CORE_FILE } from "../../../kernel/core/source.ts"
import { Errno, Job, M, NONE, P, PAGE_OWNER, ProcState, THREAD_OVER } from "../core.ts"
import { buildOf, Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import {
  actor,
  BIG,
  Busy,
  copy,
  COPY,
  FILE,
  file,
  HOME,
  INITIAL,
  LAST_PAGE,
  makeProcess,
  OTHER,
  PAGE,
  PART,
  part,
  RECIPIENTS,
  rights,
  startSibling,
  State,
  Turn,
} from "./mapping-table.ts"
import { memoryWord } from "./memory-groups/table.ts"
import { FIRST, halvesOf, NOW, SECOND, Workers } from "./memory-groups/workers.ts"

const core = coreNamed(process.env.LAB_CORE)
if (core === Core.TYPESCRIPT) throw new Error("mapped groups require a Rust core")
const code = await WebAssembly.compile(await buildOf(core, coreFile)(CORE_FILE))
const isChecked = core === Core.CHECKED

const Side = { Out: 0, Even: 1, Odd: 2 } as const
const PROGRAM = 1
const MOST_STORES = 5_000
/** A lender or a forked child, whose number is free. */
const THIRD = 2

type Calls = ReturnType<typeof actor>["calls"] & {
  mapping_wait(caller: number, how: number): bigint
}

/** One process in a memory of its own, with or without a mapping. */
function scene(isMapped = false) {
  const workers = new Workers(code)
  const { words } = workers
  makeProcess(workers, HOME, FIRST)
  const memory = workers.giveMemory(HOME, 16)
  const base = memoryWord(memory, M.State)
  words[base + M.Turn] = INITIAL
  if (isMapped) mapOne(workers, memory)
  const home = actor(workers, HOME, FIRST)
  const calls = home.calls as unknown as Calls
  const counts = () => [words[base + M.In]!, words[base + M.InNext]!]
  return { workers, words, memory, base, ...home, calls, counts }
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
function group(isMapped = false) {
  const first = scene(isMapped)
  const { workers, calls, caller, memory } = first
  equal(calls.open_group(caller), 0)
  const slot = calls.spawn_child(caller, NOW, SpawnHow.SHARES_MEMORY, 0, 0, 0)
  equal(slot, OTHER)
  workers.put(OTHER, P.Worker, SECOND)
  const other = actor(workers, OTHER, SECOND)
  equal(other.calls.learn_memory(other.caller, memory), 0)
  return { ...first, other }
}

function runnerOf(workers: Workers, slot: number): number {
  const [calls, caller] = workers.by(slot)
  const [answer, runner] = halvesOf(calls.new_runner(caller))
  equal(answer, Answer.DONE)
  equal(calls.place_pages(caller, runner, 1) > 0, true)
  return runner
}

/** Every call is wrong here, and none of them changes who is counted. */
function strict(): void {
  const { calls, caller, turn, counts, workers } = scene()
  const refused = (action: number, value: number, side: number, ...left: number[]): void => {
    equal(calls.mapping_turn(caller, action, value), -Errno.INVAL)
    equal(workers.of(HOME, P.InTurn), side)
    same(counts(), left)
  }
  refused(Turn.Out, INITIAL, Side.Out, 0, 0)
  equal(turn(Turn.In), INITIAL)
  refused(Turn.In, 0, Side.Even, 1, 0)
  refused(Turn.Out, INITIAL + 1, Side.Even, 1, 0)
  refused(Turn.Out, INITIAL - 1, Side.Even, 1, 0)
  equal(turn(Turn.Since), INITIAL)
  equal(turn(Turn.Out, INITIAL), INITIAL + 1)
  equal(turn(Turn.In), INITIAL + 1)
  refused(Turn.Out, INITIAL, Side.Odd, 0, 1)
  equal(turn(Turn.Out, INITIAL + 1), INITIAL + 1)
  same([workers.of(HOME, P.InTurn), ...counts()], [Side.Out, 0, 0])
}

/** Stops `act` before each of its stores in turn, on the same tables. `check` looks at what the page has repaired. */
function everyStop(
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

/** The other member is counted too, so a 1 that goes back twice is seen. */
function cutTurns(): number {
  const { workers, turn, counts, other } = group()
  equal(other.turn(Turn.In), INITIAL)
  let [before, after] = [0, 0]
  const agree = (step: number): void => {
    const isIn = workers.of(HOME, P.InTurn) === Side.Even
    same(counts(), [isIn ? 2 : 1, 0], `at store ${step}`)
    if (isIn) after++
    else before++
  }
  let steps = everyStop(workers, FIRST, () => void turn(Turn.In), agree)
  equal(turn(Turn.In), INITIAL)
  steps += everyStop(workers, FIRST, () => void turn(Turn.Out, INITIAL), agree)
  if (isChecked) equal(before > 0 && after > 0, true)
  return steps
}

/** An end is cut short anywhere, and whoever clears up after the Worker goes on. The other one's 1 stays. */
function cutEnds(): number {
  const { workers, calls, caller, turn, counts, other } = group()
  equal(other.turn(Turn.In), INITIAL)
  equal(turn(Turn.In), INITIAL)
  const goOn = (step: number): void => {
    workers.bury(FIRST)
    same(counts(), [1, 0], `at store ${step}`)
    equal(workers.of(OTHER, P.InTurn), Side.Even)
  }
  const act = (): void => void calls.end(caller, 0, NOW)
  const steps = everyStop(workers, FIRST, act, goOn)
  act()
  same(counts(), [1, 0])
  equal(other.turn(Turn.Out, INITIAL), INITIAL)
  return steps
}

/** While a runner may write for the member its 1 stays, and it goes with the runner. The page is cut short there and calls again. */
function cutRunners(): number {
  const { workers, words, base, calls, caller, turn, counts, other } = group()
  equal(turn(Turn.In), INITIAL)
  equal(other.turn(Turn.In), INITIAL)
  const runner = runnerOf(workers, OTHER)
  equal(other.calls.end(other.caller, 0, NOW), 0)
  same(counts(), [2, 0])
  equal(workers.of(OTHER, P.InTurn), Side.Even)
  const [page, agent] = workers.page
  const seen = asleep(calls, caller)
  const act = (): void => void page.runner_gone(agent, runner, NOW)
  const steps = everyStop(workers, PAGE_OWNER, act, (step) => {
    const isOpen = said(calls, caller, Step.AGAIN)[0] === Answer.DONE
    if (isOpen) different(workers.of(HOME, P.Wake), seen, `nobody is woken at store ${step}`)
    act()
    same(counts(), [1, 0], `at store ${step}`)
  })
  act()
  same(counts(), [1, 0])
  equal(words[base + M.Torn], 0)
  same(said(calls, caller, Step.AGAIN), [Answer.DONE, 0])
  different(workers.of(HOME, P.Wake), seen)
  return steps
}

const said = (calls: Calls, caller: number, how = 0): readonly [number, number] =>
  halvesOf(calls.mapping_wait(caller, how))
/** The caller has to wait, until its wake word isn't this. */
function asleep(calls: Calls, caller: number): number {
  const [answer, seen] = said(calls, caller)
  equal(answer, Answer.NOT_YET)
  return seen
}

/** The last Worker that may write is gone. If the page is cut short, the gate is never open for somebody who sleeps on. */
function cutBurial(): number {
  const { workers, words, base, calls, caller, turn, counts, other } = group()
  equal(turn(Turn.In), INITIAL)
  equal(other.turn(Turn.In), INITIAL)
  same(said(calls, caller), [-Errno.AGAIN, 0])
  same(said(calls, caller, Step.AGAIN), [Answer.DONE, 0])
  const [page, agent] = workers.page
  equal(page.condemn(agent, SECOND, NOW), 0)
  same(counts(), [2, 0])
  equal(words[base + M.Torn], 0)
  const seen = asleep(calls, caller)
  equal(workers.of(HOME, P.Wake), seen)
  // A wake for something else opens nothing.
  same(said(calls, caller, Step.AGAIN), [Answer.NOT_YET, seen])
  workers.repair(SECOND)
  const act = (): void => void page.bury(agent, SECOND, NOW)
  const steps = everyStop(workers, PAGE_OWNER, act, (step) => {
    const isOpen = said(calls, caller, Step.AGAIN)[0] === Answer.DONE
    if (isOpen) different(workers.of(HOME, P.Wake), seen, `nobody is woken at store ${step}`)
    act()
    same(counts(), [1, 0], `at store ${step}`)
    equal(words[base + M.Lost], 0)
  })
  act()
  same(counts(), [1, 0])
  same(said(calls, caller, Step.AGAIN), [Answer.DONE, 0])
  different(workers.of(HOME, P.Wake), seen)
  return steps
}

/** A member is lost by itself while the memory has a mapping. No commit says so without saying that the copy is torn. */
function cutLoss(): number {
  const { workers, words, base, calls, caller } = group(true)
  const [page, agent] = workers.page
  const isWhole = (step: number): void => {
    if (words[base + M.Lost] !== 0) equal(words[base + M.Torn], 1, `at store ${step}`)
  }
  let steps = everyStop(
    workers,
    PAGE_OWNER,
    () => void page.condemn(agent, SECOND, NOW),
    isWhole,
  )
  const bury = (): void => void page.bury(agent, SECOND, NOW)
  steps += everyStop(workers, PAGE_OWNER, bury, (step) => {
    isWhole(step)
    bury()
    equal(words[base + M.Torn], 1, `at store ${step}`)
  })
  bury()
  equal(words[base + M.Torn], 1)
  same(said(calls, caller), [-Errno.INTR, 0])
  return steps
}

/** A further thread that ends takes back its own 1, and the first one's stays. */
function siblings(): void {
  const { workers, memory, turn, counts } = scene()
  const sibling = startSibling(workers, memory)
  equal(turn(Turn.In), INITIAL)
  equal(sibling.turn(Turn.In), INITIAL)
  sibling.calls.end(sibling.caller, THREAD_OVER, NOW)
  same(counts(), [1, 0])
  equal(workers.of(HOME, P.State), ProcState.Running)
  equal(turn(Turn.Since), INITIAL)
  equal(turn(Turn.Out, INITIAL), INITIAL)
  same(counts(), [0, 0])
}

/** What the thread says of itself goes with the memory, and it is out in the next one. */
function moves(): void {
  const { workers, calls, caller, turn, counts, memory } = scene()
  makeProcess(workers, THIRD, FIRST)
  const third = actor(workers, THIRD, FIRST)
  equal(turn(Turn.In), INITIAL)
  equal(calls.pass_memory(caller, THIRD), 0)
  equal(workers.of(THIRD, P.Memory), memory + 1)
  same([workers.of(HOME, P.InTurn), workers.of(THIRD, P.InTurn)], [Side.Out, Side.Even])
  same(counts(), [1, 0])
  equal(third.turn(Turn.Out, INITIAL), INITIAL)
  equal(third.turn(Turn.In), INITIAL)
  equal(third.calls.release_memory(third.caller), 0)
  equal(workers.of(THIRD, P.InTurn), Side.Out)
  same(counts(), [0, 0])
}

/** Nothing has changed after a refusal, but for hints. */
function refuses(workers: Workers, call: () => number, errno: number): void {
  const before = workers.save()
  equal(call(), -errno)
  equal(workers.isAs(before), true)
}
function refusals(): void {
  const { workers, calls, caller, memory } = group()
  equal(calls.add_program(caller, PROGRAM, Job.Thread), 0)
  const spawn = (): number => calls.spawn_thread(caller, PROGRAM, 0, 0, 0, NOW)
  refuses(workers, spawn, Errno.NOSYS)
  equal(workers.of(HOME, P.Threads), 0)
  equal(workers.of(HOME, P.Memory), memory + 1)

  const threaded = scene()
  startSibling(threaded.workers, threaded.memory)
  refuses(threaded.workers, () => threaded.calls.open_group(threaded.caller), Errno.INVAL)

  const lent = scene()
  const child = lent.calls.fork(lent.caller, NOW)
  equal(child, OTHER)
  lent.workers.put(child, P.Worker, FIRST)
  equal(lent.calls.pass_memory(lent.caller, child), 0)
  const borrower = actor(lent.workers, child, FIRST)
  const open = (): number => borrower.calls.open_group(borrower.caller)
  refuses(lent.workers, open, Errno.INVAL)
  // It says so of itself, whoever is its parent by now.
  lent.workers.put(child, P.Parent, NONE)
  refuses(lent.workers, open, Errno.INVAL)
  // A program of its own is in a memory of its own.
  lent.workers.put(child, P.Executed, 1)
  equal(open(), 0)
}

/** Only for a member of a group a note can be of the turn before, when each has one thread. */
function lags(): void {
  for (const [{ workers, words, calls, caller, turn }, behind] of [
    [scene(true), 0],
    [group(true), 1],
  ] as const) {
    equal(workers.of(HOME, P.Threads), 0)
    equal(calls.mapping_busy(caller, PART, Busy.Take), 0)
    const since = turn(Turn.Since)
    equal(calls.mapping_exchange(caller, COPY, BIG, since, 1), 0)
    equal(words[copy + MemoryMap.Brought], since - behind)
    equal(calls.mapping_busy(caller, PART, Busy.Release), 0)
  }
}

const cases = { strict, siblings, moves, refusals, lags }
const cuts = { cutTurns, cutEnds, cutRunners, cutBurial, cutLoss }
let wrong = 0
for (const [name, check] of Object.entries({ ...cases, ...cuts })) {
  try {
    const steps = check()
    if (isChecked && steps === 0) throw new Error("it was never cut short")
    console.log(steps === undefined ? `ok: ${name}` : `ok: ${name}, ${steps} stores`)
  } catch (error) {
    wrong++
    console.log(`WRONG: ${name}: ${String(error).split("\n").slice(0, 12).join(" ")}`)
  }
}
process.exitCode = wrong === 0 ? 0 : 1
