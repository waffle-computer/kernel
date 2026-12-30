/** Threads that wait in the middle of an exchange. They stay in, so nobody may depend on their going out. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import type { MapReference } from "../../../../kernel/shared-memory/turns/part.ts"
import { type Steps, WaitFor } from "../../../../kernel/shared-memory/turns/steps.ts"
import type { ThreadTurns } from "../../../../kernel/shared-memory/turns/thread.ts"
import { M } from "../../core.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import { AT, type Program, run, System, type Thread } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const [OLDER, NEWER] = AT
const ADD32 = 0x1e
/** From the start of a mapping, behind the stores of both. */
const WORD = 8
/** Far more than two threads with two parts need. */
const MOST_ROUNDS = 20
type Kind = (typeof WaitFor)[keyof typeof WaitFor]

/** Two threads of one program in two Workers, and two files. A walk begins with the newer mapping. */
function siblings() {
  const system = new System()
  const a = system.program().thread()
  run(a.turns.start())
  const older = a.of.map("older", a, { at: OLDER })
  const newer = a.of.map("newer", a, { at: NEWER })
  const b = a.of.sibling(system.other)
  run(b.turns.start())
  return { system, a, b, older, newer }
}

const threadsIn = (of: Program): number => of.word(M.In) + of.word(M.InNext)

function* inOrder(turns: ThreadTurns, maps: readonly MapReference[]): Steps<void> {
  for (const map of maps) expect(yield* turns.exchange(map)).toBe(true)
}

/** What both do at once. The first one comes to the newer part first, and the second one waits at the older part. */
interface Way {
  readonly name: string
  /** What is in the word behind the stores afterwards, in each part. */
  readonly word: number
  begin(turns: ThreadTurns, near: MapReference, far: MapReference): Steps<unknown>
}
const WAYS: readonly Way[] = [
  { name: "barrier", word: 0, begin: (turns) => turns.barrier() },
  { name: "exchanges", word: 0, begin: (turns, near, far) => inOrder(turns, [near, far]) },
  // Its walk goes to both parts for the stores, and then it takes the part of its own word.
  {
    name: "atomic",
    word: 1,
    begin: (turns, near) => turns.atomic(ADD32, near.copy + WORD, 1n, 0n),
  },
]

/** Whenever one of them has a part, the other one goes on as far as it can. Answers the parts that each one waited for. */
function finishBoth(system: System, both: readonly Steps<unknown>[], first: number) {
  const waited: [Set<number>, Set<number>] = [new Set(), new Set()]
  const isRunning = [false, false]
  const isDone = [false, false]
  const step = (which: number): void => {
    if (isRunning[which] || isDone[which]) return
    isRunning[which] = true
    const result = both[which]!.next()
    isDone[which] = result.done === true
    if (!result.done) waited[which]!.add(result.value.part)
    isRunning[which] = false
  }
  system.held = () => {
    step(0)
    step(1)
  }
  for (let round = 0; round < MOST_ROUNDS && isDone.includes(false); round++) {
    step(first)
    step(1 - first)
  }
  system.held = undefined
  expect(isDone).toEqual([true, true])
  return waited
}

function checkEnd(system: System, a: Thread, b: Thread, maps: readonly MapReference[]): void {
  for (const { part } of maps) expect(system.busyOf(part)).toBe(0)
  expect(threadsIn(a.of)).toBe(2)
  const turn = a.of.word(M.Turn)
  for (let i = 0; i < 2; i++) for (const thread of [a, b]) thread.call()
  expect(a.of.word(M.Turn)).toBeGreaterThan(turn)
  for (const { turns } of [a, b]) turns.leave()
  expect(threadsIn(a.of)).toBe(0)
}

/** Begins, and comes as far as its first part, which the page has or whose buffer isn't here yet. */
function beginAt(system: System, thread: Thread, kind: Kind, part: number, steps: Steps<unknown>) {
  const isBusy = kind === WaitFor.Busy
  if (isBusy) system.asPage(part, Busy.Take)
  else thread.late.add(part)
  const holder = system.busyOf(part)
  expect(steps.next().value).toEqual(isBusy ? { kind, part, holder } : { kind, part })
  if (isBusy) system.asPage(part, Busy.Release)
  return steps
}

/** Each of them stands at another part, and has still to go to the one where the other is. Whether one waited there too. */
function meet(kind: Kind, { word, begin }: Way, first: number): boolean {
  const { system, a, b, older, newer } = siblings()
  const maps = [older, newer]
  for (const { copy } of maps) {
    a.store(copy, 1)
    b.store(copy + 1, 1)
  }
  const both = [
    beginAt(system, a, kind, newer.part, begin(a.turns, newer, older)),
    beginAt(system, b, kind, older.part, begin(b.turns, older, newer)),
  ]
  // Both are in while they wait, and neither has a part.
  expect(threadsIn(a.of)).toBe(2)
  for (const { part } of maps) expect(system.busyOf(part)).toBe(0)
  for (const { late } of [a, b]) late.clear()
  const [ofFirst, ofSecond] = finishBoth(system, both, first)
  for (const { part } of maps) {
    const file = system.file(part)
    expect([file[0], file[1], file[WORD]]).toEqual([1, 1, word])
  }
  checkEnd(system, a, b, maps)
  return ofFirst.has(older.part) || ofSecond.has(newer.part)
}

/** In each way, and with each of them the first to go on. */
function meetInEachWay(kind: Kind): void {
  for (const way of WAYS) {
    const isWaitedFor = [0, 1].map((first) => meet(kind, way, first))
    expect({ way: way.name, isWaitedFor: isWaitedFor.includes(true) }).toEqual({
      way: way.name,
      isWaitedFor: true,
    })
  }
}

inRust("two threads that wait for each other's part with Busy both finish", () =>
  meetInEachWay(WaitFor.Busy),
)

inRust("two threads that wait for the buffers of each other's part both finish", () =>
  meetInEachWay(WaitFor.Buffer),
)

inRust("a sibling's calls go on while one waits in its exchange, and the turns after it", () => {
  const { system, a, b, newer } = siblings()
  const other = system.program(system.other).thread()
  run(other.turns.start())
  other.of.map("newer", other, { at: NEWER })
  a.late.add(newer.part)
  a.store(NEWER, 9)
  const steps = a.turns.before()
  expect(steps.next().value).toEqual({ kind: WaitFor.Buffer, part: newer.part })
  const turn = a.of.word(M.Turn)
  const file = system.file(newer.part)
  for (let i = 1; i <= 100; i++) {
    b.store(NEWER + i, i)
    // Neither may wait for anything.
    b.call()
    expect(file[i]).toBe(i)
    other.store(NEWER + 200, i)
    other.call()
    b.call()
    expect(b.of.data[NEWER + 200]).toBe(i)
  }
  expect(a.of.word(M.Turn) - turn).toBeLessThanOrEqual(1)
  expect(threadsIn(a.of)).toBe(2)
  a.late.clear()
  expect(steps.next().done).toBe(true)
  expect(file[0]).toBe(9)
  checkEnd(system, a, b, [newer])
})
