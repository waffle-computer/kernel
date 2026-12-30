/** Turns that are far ahead of what a mapping has brought, or go round, and notes that are as old as the program. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import type { MapReference } from "../../../../kernel/shared-memory/turns/part.ts"
import { M } from "../../../../kernel/tables/layout.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import { AT, PAGE, piece, run, System, type Thread } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const [HERE, NEXT, READ_ONLY] = AT
const QUARTER = 2 ** 30
const HALF = 2 ** 31
const CYCLE = 2 ** 32
const PIECES = PAGE / piece
/**
 * What the next sample can be ahead of Brought when it is taken. A mapping is taken at a quarter, so nobody comes to the others. The
 * last one is where every note but the one before Brought counts.
 */
const TOO_FAR = [QUARTER, QUARTER + 1, HALF - 1, HALF, HALF + 1, HALF + 2, CYCLE - 3]
/** Where Brought is before the jump: far from zero, and so that the jump of a quarter goes over zero. */
const FROM = [100, -5]
/** More than an old note can hold up a mapping of one page, when the turns come past it. */
const A_FEW = 12

function one(turn: number) {
  const system = new System()
  const a = system.program().thread()
  a.of.setWord(M.Turn, turn)
  run(a.turns.start())
  const map = a.of.map("file", a)
  run(a.turns.before())
  return { system, a, map }
}

/** All notes look older than Brought. Nobody may be in but this thread. The next sample is `distance` ahead of Brought. */
function far(a: Thread, map: MapReference, distance: number): number {
  const { brought } = a.of.row(map)
  const start = map.copy / piece
  a.of.notes.fill(brought - 1, start - 1, start + PIECES)
  a.turns.leave()
  a.of.setWord(M.Turn, brought + distance - 1)
  run(a.turns.enter())
  return brought
}

/** One byte in each piece without a note, at different places of a piece. */
function storeUnnoted(a: Thread, map: MapReference): void {
  for (const [i, at] of [0, 777, piece - 1, 31].entries())
    a.of.data[map.copy + i * piece + at] = i + 1
}

inRust("a quiet mapping takes no Busy one turn before a quarter of the cycle", () => {
  for (const from of FROM) {
    const { system, a, map } = one(from)
    const brought = far(a, map, QUARTER - 1)
    storeUnnoted(a, map)
    system.held = () => expect.unreachable("a quiet mapping was taken")
    run(a.turns.before())
    expect(a.of.row(map).brought).toBe(brought)
    expect(system.bringsOf(map.part)).toBe(0n)
  }
})

inRust("from a quarter of the cycle on a mapping is taken once, and only for what is noted", () => {
  for (const from of FROM)
    for (const distance of TOO_FAR) {
      const { system, a, map } = one(from)
      const brought = far(a, map, distance)
      storeUnnoted(a, map)
      let holds = 0
      system.held = () => void holds++
      run(a.turns.before())
      expect(holds).toBe(1)
      // Nobody can store without a note, so nobody looks for that.
      expect(system.bringsOf(map.part)).toBe(0n)
      expect(a.of.row(map).brought).toBe((brought + distance) >>> 0)
      // Nor do these, unless the turns are just coming past them.
      const start = map.copy / piece
      a.of.notes.fill(brought + distance - 1, start - 1, start + PIECES)
      run(a.turns.before())
      expect(holds).toBe(1)
    }
})

inRust("a store that is noted goes out at any distance, beside old notes and news", () => {
  for (const from of FROM)
    for (const distance of TOO_FAR) {
      const { system, a, map } = one(from)
      const b = system.program(system.other).thread()
      run(b.turns.start())
      b.of.map("file", b)
      const brought = far(a, map, distance)
      a.store(HERE + 3, 7)
      // Not noted, in a piece without news.
      a.of.data[HERE + 2 * piece] = 8
      b.store(HERE + piece + 5, 9)
      b.call()
      run(a.turns.before())
      const file = system.file(map.part)
      expect([file[3], file[2 * piece], file[piece + 5]]).toEqual([7, 0, 9])
      expect(a.of.data[HERE + piece + 5]).toBe(9)
      const { brought: now, seen } = a.of.row(map)
      expect(now).toBe((brought + distance) >>> 0)
      expect(seen).toBe(system.bringsOf(map.part))
    }
})

inRust(
  "each writable mapping is looked at, also while a sibling sleeps, and none for reading",
  () => {
    const { system, a, map } = one(100)
    const sibling = a.of.sibling()
    run(sibling.turns.start())
    sibling.turns.leave()
    const next = a.of.map("next", a, { at: NEXT })
    const read = a.of.map("read", a, { at: READ_ONLY, isWritten: false })
    far(a, map, HALF + 2)
    run(sibling.turns.enter())
    sibling.store(HERE + 1, 5)
    sibling.turns.leave()
    const taken: number[] = []
    system.held = (part) => void taken.push(part)
    run(a.turns.before())
    expect(taken.toSorted()).toEqual([map.part, next.part].toSorted())
    expect(taken).not.toContain(read.part)
    expect(system.file(map.part)[1]).toBe(5)
    // With company Brought stays one turn behind the sample.
    const { brought } = a.of.row(map)
    expect(brought).toBe((a.of.word(M.Turn) - 1) >>> 0)
    run(sibling.turns.enter())
    sibling.store(HERE + 2, 6)
    sibling.call()
    expect(system.file(map.part)[2]).toBe(6)
  },
)

inRust("old notes leave a mapping quiet after a few calls, wherever the turn is", () => {
  for (const note of [0, 5, HALF, CYCLE - 1])
    // Just before the turn comes past the note, and with the note a half and three quarters of the cycle back.
    for (const ahead of [-3, HALF - 2, HALF + 10, HALF + QUARTER]) {
      const { system, a, map } = one((note + ahead) >>> 0)
      const start = map.copy / piece
      a.of.notes.fill(note, start - 1, start + PIECES)
      for (let call = 0; call < A_FEW; call++) a.call()
      system.held = () => expect.unreachable(`note ${note}, turn ${a.turn}`)
      for (let call = 0; call < A_FEW; call++) a.call()
      system.held = undefined
      a.store(HERE + 9, 4)
      a.call()
      expect(system.file(map.part)[9]).toBe(4)
    }
})

inRust("the distance is that of the sample, and not of the turn during the walk", () => {
  const { system, a, map } = one(100)
  const next = a.of.map("next", a, { at: NEXT })
  far(a, map, QUARTER - 1)
  a.store(NEXT, 1)
  const taken: number[] = []
  // The newest mapping comes first. A sibling could move the turn once while this thread is in.
  system.held = (part) => {
    taken.push(part)
    a.of.setWord(M.Turn, a.of.word(M.Turn) + 1)
  }
  run(a.turns.before())
  expect(taken).toEqual([next.part])
})
