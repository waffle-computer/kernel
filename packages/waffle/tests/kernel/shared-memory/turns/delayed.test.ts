/** Threads that stand still while the turns of their siblings go on: between two kernel calls, in a walk, and before a store. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { Turn } from "../../../../kernel/shared-memory/calls.ts"
import type { ThreadOptions } from "../../../../kernel/shared-memory/turns/part.ts"
import { WaitFor } from "../../../../kernel/shared-memory/turns/steps.ts"
import { M } from "../../../../kernel/tables/layout.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import { AT, piece, run, System, type Thread } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const [HERE] = AT
const HALF = 2 ** 31
const CYCLE = 2 ** 32
const PATH = "file"
/** Around the numbers where a distance changes its sign, or goes round. */
const TURNS = [100, -2, -1, 0, 1, HALF - 1, HALF]

const threadsIn = ({ of }: Thread): number => of.word(M.In) + of.word(M.InNext)

/** Something of a test before each kernel call of the thread. */
const beforeEachCall =
  (act: () => void) =>
  (given: ThreadOptions): ThreadOptions => {
    const { kernel, stage, around } = given.core
    const whole = <T>(work: () => T): T => {
      act()
      return given.core.whole(work)
    }
    return { ...given, core: { kernel, stage, around, whole } }
  }

/** A thread, and a sibling that is out. `pass` happens before each kernel call of its `before` that finds the thread out. */
function standing(pass: (a: Thread, sibling: Thread) => void) {
  const system = new System()
  let isWatched = false
  const act = (): void => {
    if (isWatched && threadsIn(a) === 0) pass(a, sibling)
  }
  const a = system.program().thread({ change: beforeEachCall(act) })
  run(a.turns.start())
  const map = a.of.map(PATH, a)
  const sibling = a.of.sibling()
  run(sibling.turns.start())
  sibling.turns.leave()
  const before = (): void => {
    isWatched = true
    run(a.turns.before())
    isWatched = false
  }
  return { system, a, sibling, map, before }
}

inRust(
  "a sample is at most one turn old, however long a thread stands still before it goes in",
  () => {
    for (const ahead of [40, HALF + 6, CYCLE - 2]) {
      const { system, a, map, before } = standing(({ of }) =>
        of.setWord(M.Turn, of.word(M.Turn) + ahead),
      )
      a.store(HERE, 1)
      before()
      // One for the sample, and one for the company.
      expect((a.turn - a.of.row(map).brought) >>> 0).toBeLessThanOrEqual(2)
      expect(system.file(map.part)[0]).toBe(1)
      a.store(HERE + 1, 2)
      a.call()
      expect(system.file(map.part)[1]).toBe(2)
    }
  },
)

inRust("siblings that have passed a sample make nobody look at what isn't noted", () => {
  const { system, a, map, before } = standing((_, sibling) => {
    run(sibling.turns.enter())
    for (let i = 1; i <= 40; i++) {
      sibling.store(HERE + 1, i)
      sibling.call()
    }
    sibling.turns.leave()
  })
  a.store(HERE, 1)
  a.of.data[HERE + 2 * piece] = 7
  before()
  const file = system.file(map.part)
  expect([file[0], file[2 * piece]]).toEqual([1, 0])
})

inRust("an exchange that waited takes Brought back by one turn, and hides nothing", () => {
  for (const turn of TURNS) {
    const system = new System()
    const a = system.program().thread()
    const b = system.program(system.other).thread()
    a.of.setWord(M.Turn, turn)
    run(a.turns.start())
    run(b.turns.start())
    const map = a.of.map(PATH, a)
    b.of.map(PATH, b)
    const sibling = a.of.sibling()
    run(sibling.turns.start())
    a.store(HERE, 1)
    // Not noted for long, so it never goes out.
    const start = HERE / piece
    a.of.notes.fill(turn - 100, start + 1, start + 4)
    a.of.data[HERE + 2 * piece] = 7
    system.late.add(map.part)
    const steps = a.turns.before()
    // The sibling is still in `turn`, so that is what this one was told. It waits with it.
    expect(steps.next().value).toEqual({ kind: WaitFor.Buffer, part: map.part })
    system.late.clear()
    sibling.store(HERE + 1, 2)
    run(sibling.turns.before())
    expect(a.of.row(map).brought).toBe(turn >>> 0)
    b.store(HERE + 2, 3)
    b.call()
    expect(steps.next().done).toBe(true)
    const { brought, seen } = a.of.row(map)
    expect(brought).toBe((turn - 1) >>> 0)
    expect(seen).toBe(system.bringsOf(map.part))
    sibling.store(HERE + 3, 4)
    sibling.call()
    a.store(HERE + 4, 5)
    a.call()
    const file = system.file(map.part)
    expect(Array.from(file.subarray(0, 5))).toEqual([1, 2, 3, 4, 5])
    expect(Array.from(a.of.data.subarray(HERE, HERE + 5))).toEqual([1, 2, 3, 4, 5])
    expect(file[2 * piece]).toBe(0)
  }
})

/**
 * Three threads begin in one turn. The first one goes on, and the second one stores and calls. While it stands in front of the
 * note, the third one begins a call too, so the first one can go in one turn later. It writes its note over that of the second one, and
 * hasn't stored yet. That note is one turn after the second one's own.
 */
inRust("a sibling's note that is one turn ahead hides no store that is under it", () => {
  for (const turn of TURNS) {
    const system = new System()
    let atNote: (() => void) | undefined
    const second = system.program().thread({
      change: (given) => ({
        ...given,
        run: {
          ...given.run,
          hasStores: (map) => {
            atNote?.()
            return given.run.hasStores(map)
          },
        },
      }),
    })
    second.of.setWord(M.Turn, turn)
    run(second.turns.start())
    const map = second.of.map(PATH, second)
    const first = second.of.sibling()
    const third = second.of.sibling()
    run(first.turns.start())
    run(third.turns.start())
    run(first.turns.before())
    second.store(HERE, 1)
    atNote = () => {
      atNote = undefined
      // It hasn't looked at the mapping yet, or it would bring the store itself.
      expect(second.of.calls.call("mapping_turn", third.caller, Turn.Renew, 0)).toBe(0)
      first.turns.leave()
      run(first.turns.enter())
      expect(first.turn).toBe((turn + 2) >>> 0)
      expect(second.turn).toBe((turn + 1) >>> 0)
      second.of.notes[HERE / piece] = first.turn
    }
    run(second.turns.before())
    expect(atNote).toBeUndefined()
    expect(system.file(map.part)[0]).toBe(1)
  }
})
