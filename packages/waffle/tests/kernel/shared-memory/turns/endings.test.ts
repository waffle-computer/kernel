/** A thread that is lost, or whose exchange breaks off, while others need its parts or its memory. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { EPERM } from "../../../../core/control/errno.ts"
import { Busy, MapFlag } from "../../../../kernel/shared-memory/calls.ts"
import { Ending, ThreadEnded, WaitFor } from "../../../../kernel/shared-memory/turns/steps.ts"
import { M, THREAD_OVER } from "../../../../kernel/tables/layout.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import { OTHER } from "../../world.ts"
import { AT, PAGE, run, System, type Thread } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const [HERE] = AT
const PATH = "file"
const ADD32 = 0x1e

function ended(work: () => unknown): ThreadEnded {
  try {
    work()
  } catch (error) {
    if (error instanceof ThreadEnded) return error
    throw error
  }
  throw new Error("the thread went on")
}

/** A program with the file, and another program that has it too. */
function two() {
  const system = new System()
  const a = system.program().thread()
  const b = system.program(system.other).thread()
  run(a.turns.start())
  run(b.turns.start())
  const map = a.of.map(PATH, a)
  b.of.map(PATH, b)
  return { system, a, b, map, part: map.part }
}

/** The part as the thread's own Worker has it, for a caller that keeps Busy itself. */
function take(thread: Thread, part: number) {
  const { of, caller } = thread
  const { calls, system } = of
  expect(calls.call("mapping_busy", caller, part, Busy.Take)).toBe(0)
  calls.call("mapping_part", caller, part)
  return system.hold(thread, part, system.buffers.get(part)!, calls.part().brings)
}

inRust("an exchange that throws tears its memory, frees Busy, and ends only this program", () => {
  const { system, a, b, part } = two()
  const sibling = a.of.sibling()
  run(sibling.turns.start())
  a.store(HERE, 1)
  const fault = new Error("cut off")
  system.held = () => {
    system.held = undefined
    throw fault
  }
  const end = ended(() => run(a.turns.before()))
  expect(end.reason).toBe(Ending.Broken)
  expect(end.cause).toBe(fault)
  expect(a.of.word(M.Torn)).toBe(1)
  expect(system.busyOf(part)).toBe(0)
  expect(ended(() => run(sibling.turns.after())).reason).toBe(Ending.Torn)
  expect(ended(() => run(sibling.turns.before())).reason).toBe(Ending.Torn)
  b.store(HERE + 1, 2)
  b.call()
  expect(system.file(part)[1]).toBe(2)
})

/** What a thread does with its part, and whether it has stored something before. */
const GIVES: readonly (readonly [hasStored: boolean, (a: Thread) => unknown])[] = [
  [true, (a) => run(a.turns.before())],
  [false, (a) => run(a.turns.atomic(ADD32, HERE, 1n, 0n))],
]

inRust(
  "an exchange that can't publish what it has merged ends the program and isn't made again",
  () => {
    for (const [hasStored, give] of GIVES) {
      const { system, a, b, part } = two()
      if (hasStored) a.store(HERE, 1)
      const fault = new Error("not published")
      let raises = 0
      // Only the first one fails, so a second try would seem to work.
      system.raising = () => {
        if (raises++ === 0) throw fault
      }
      const end = ended(() => give(a))
      expect(end.reason).toBe(Ending.Broken)
      expect(end.cause).toBe(fault)
      // The twin says that the file has the store. It hasn't, and nobody would ever give it.
      expect(a.of.data[HERE + PAGE]).toBe(hasStored ? 1 : 0)
      expect(system.file(part)[0]).toBe(0)
      expect(system.bringsOf(part)).toBe(0n)
      expect(a.of.word(M.Torn)).toBe(1)
      // Busy is free already, and another Worker's hold isn't given back by the one that broke off.
      take(b, part)
      expect(a.of.calls.call("mapping_busy", a.caller, part, Busy.Release)).toBe(-EPERM)
      expect(b.of.calls.call("mapping_busy", b.caller, part, Busy.Release)).toBe(0)
      expect(ended(() => run(a.turns.before())).reason).toBe(Ending.Torn)
      expect(raises).toBe(1)
      b.store(HERE + 1, 2)
      b.call()
      expect(Array.from(system.file(part).subarray(0, 2))).toEqual([0, 2])
    }
  },
)

inRust(
  "a sibling's Worker is lost with the part, and this thread hears of it after its wait",
  () => {
    const { system, a, part } = two()
    const sibling = a.of.sibling(system.other)
    run(sibling.turns.start())
    const { calls } = system.program(system.other)
    expect(calls.call("mapping_busy", sibling.caller, part, Busy.Take)).toBe(0)
    a.store(HERE, 1)
    let waits = 0
    const end = ended(() =>
      run(a.turns.before(), (wait) => {
        expect(wait).toEqual({ kind: WaitFor.Busy, part, holder: OTHER + 1 })
        waits++
        system.lose(OTHER)
      }),
    )
    expect(waits).toBe(1)
    expect(end.reason).toBe(Ending.Torn)
    expect(system.busyOf(part)).toBe(0)
    expect(system.file(part)[0]).toBe(0)
  },
)

inRust(
  "another program's Worker is lost with the part, and this one goes on with what is there",
  () => {
    const { system, a, b, part } = two()
    expect(b.of.calls.call("mapping_busy", b.caller, part, Busy.Take)).toBe(0)
    system.file(part)[9] = 5
    a.store(HERE, 1)
    run(a.turns.before(), () => system.lose(OTHER))
    expect(a.of.word(M.Torn)).toBe(0)
    expect(system.file(part)[0]).toBe(1)
    expect(system.busyOf(part)).toBe(0)
  },
)

inRust("a borrower that breaks off leaves the lender a memory to fill anew", () => {
  const { system, a, map, part } = two()
  const { core, task } = a.of
  a.store(HERE, 1)
  run(a.turns.before())
  a.turns.leave()
  const slot = core.fork(task.slot)!
  expect(slot).toBeGreaterThan(0)
  core.passMemory(task.slot, slot)
  const borrower = a.of.sharedWith(slot)
  run(borrower.turns.start())
  borrower.store(HERE + 1, 2)
  borrower.call()
  expect(system.file(part)[1]).toBe(2)
  borrower.store(HERE + 2, 3)
  system.held = () => {
    system.held = undefined
    throw new Error("cut off")
  }
  expect(ended(() => run(borrower.turns.before())).reason).toBe(Ending.Broken)
  core.passMemory(slot, task.slot)
  expect(a.of.word(M.Torn)).toBe(0)
  expect(a.of.word(M.In) + a.of.word(M.InNext)).toBe(0)
  // Nobody exchanges the copy before it is filled.
  expect(a.of.calls.call("mapping_next", a.caller, 0)).toBe(0)
  a.of.fill(map, HERE + PAGE, a)
  run(a.turns.enter())
  expect(Array.from(a.of.data.subarray(HERE, HERE + 3))).toEqual([1, 2, 0])
  a.store(HERE + 2, 4)
  a.call()
  expect(system.file(part)[2]).toBe(4)
})

inRust("a caller with Busy fills, and has it still after that", () => {
  const { system, a, map, part } = two()
  system.file(part)[3] = 7
  a.turns.fill({ copy: HERE, twin: HERE + PAGE, bytes: PAGE }, take(a, part))
  expect([a.of.data[HERE + 3], a.of.data[HERE + PAGE + 3]]).toEqual([7, 7])
  expect(a.of.calls.call("mapping_busy", a.caller, part, Busy.Check)).toBe(0)
  expect(a.of.calls.call("mapping_busy", a.caller, part, Busy.Release)).toBe(0)
  expect(a.of.row(map).flags & MapFlag.Filled).toBe(MapFlag.Filled)
  expect(a.of.word(M.Torn)).toBe(0)
})

inRust("a fill that throws and a caller's own failure free Busy only after Torn", () => {
  for (const fails of [
    (a: Thread, file: ReturnType<typeof take>) =>
      a.turns.fill({ copy: HERE + 1, twin: 0, bytes: PAGE }, file),
    (a: Thread) => {
      throw a.turns.tear(new Error("mapping_fill"))
    },
  ]) {
    const { system, a, part } = two()
    const file = take(a, part)
    expect(ended(() => fails(a, file)).reason).toBe(Ending.Broken)
    expect(a.of.word(M.Torn)).toBe(1)
    expect(system.busyOf(part)).toBe(0)
    expect(a.of.calls.call("mapping_busy", a.caller, part, Busy.Release)).toBe(-EPERM)
  }
})

inRust("a full stack is noticed before the turn changes or the part is taken", () => {
  const { system, a, part } = two()
  a.store(HERE, 1)
  let taken = 0
  system.held = () => void taken++
  // Each level tries once more on its way back, so some of them have only a little room.
  function deep(): void {
    try {
      deep()
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
    }
    if (a.of.word(M.Torn) !== 0) throw new Error("an exchange began without room for it")
    if (taken > 0) return
    try {
      run(a.turns.before())
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
    }
  }
  deep()
  expect(taken).toBeGreaterThan(0)
  expect(a.of.word(M.Torn)).toBe(0)
  expect(system.busyOf(part)).toBe(0)
  expect(system.file(part)[0]).toBe(1)
})

/** Everything that a thread does when it goes in or out, and whether it is in before that. */
const PASSAGES = [
  { name: "before a call", isIn: true, pass: (a: Thread) => run(a.turns.before()) },
  { name: "before a sleep", isIn: true, pass: (a: Thread) => a.turns.leave() },
  { name: "after a sleep", isIn: false, pass: (a: Thread) => run(a.turns.enter()) },
] as const

/** The kernel hears of other work when it gives its lock back. That can throw, and the change is made by then. */
for (const { name, isIn, pass } of PASSAGES)
  inRust(`a thread that doesn't hear its turn ${name} ends, and holds up nobody`, () => {
    const system = new System()
    const fault = new Error("no answer")
    let isLost = false
    const a = system.program().thread({
      change: (given) => {
        const { kernel, stage, around } = given.core
        const whole = <T>(work: () => T): T => {
          const answer = given.core.whole(work)
          if (isLost) throw fault
          return answer
        }
        return { ...given, core: { kernel, stage, around, whole } }
      },
    })
    run(a.turns.start())
    const { part } = a.of.map(PATH, a)
    const sibling = a.of.sibling(system.other)
    run(sibling.turns.start())
    if (!isIn) a.turns.leave()
    isLost = true
    const end = ended(() => pass(a))
    expect(end.reason).toBe(Ending.Lost)
    expect(end.cause).toBe(fault)
    expect(a.of.word(M.Torn)).toBe(0)
    // Its end takes it out by its row, and the turns of the others go on.
    a.core.end(a.slot, THREAD_OVER)
    expect(a.of.word(M.In) + a.of.word(M.InNext)).toBe(1)
    const turn = a.of.word(M.Turn)
    sibling.store(HERE, 1)
    for (let i = 0; i < 3; i++) sibling.call()
    expect(a.of.word(M.Turn)).toBe(turn + 3)
    expect(system.file(part)[0]).toBe(1)
  })
