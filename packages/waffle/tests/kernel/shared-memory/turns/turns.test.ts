import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { WaitFor } from "../../../../kernel/shared-memory/turns/steps.ts"
import { M } from "../../core.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import { OTHER } from "../../world.ts"
import { AT, PAGE, piece, run, System, type Thread } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const PATH = "file"
const [HERE] = AT
const INITIAL = 2

/** Two programs in two Workers, each with the file for writing. The first one's memory has seen so many turns. */
function two(turn = INITIAL) {
  const system = new System()
  const a = system.program().thread()
  const b = system.program(system.other).thread()
  a.of.setWord(M.Turn, turn)
  run(a.turns.start())
  run(b.turns.start())
  const ours = a.of.map(PATH, a)
  const theirs = b.of.map(PATH, b)
  expect(theirs.part).toBe(ours.part)
  return { system, a, b, ours, theirs, part: ours.part }
}

inRust("a store reaches the other program at its next call, and a quiet call takes no part", () => {
  const { system, a, b, ours, part } = two()
  expect(a.of.word(M.Notes)).toBe(a.program.store_notes.value)
  a.store(HERE + 5, 7)
  b.store(HERE + 6, 9)
  a.call()
  expect(system.file(part)[5]).toBe(7)
  expect(b.of.data[HERE + 5]).toBe(0)
  b.call()
  expect(Array.from(b.of.data.subarray(HERE + 5, HERE + 7))).toEqual([7, 9])
  expect(a.of.data[HERE + 6]).toBe(0)
  a.call()
  expect(a.of.data[HERE + 6]).toBe(9)
  const { brings } = a.of.row(ours)
  system.held = () => expect.unreachable("a quiet call took the part")
  a.call()
  a.call()
  expect(system.bringsOf(part)).toBe(brings)
})

inRust("news that comes during a call is there when it returns", () => {
  const { a, b } = two()
  a.call(() => {
    b.store(HERE, 3)
    b.call()
  })
  expect(a.of.data[HERE]).toBe(3)
})

inRust("each In sets the program's turn, also past zero, and no store is lost there", () => {
  const { system, a, b, part } = two(-3)
  const turns: number[] = []
  for (let i = 1; i < 9; i++) {
    a.store(HERE + i, i)
    a.call()
    expect(system.file(part)[i]).toBe(i)
    turns.push(a.turn)
    expect(a.turn).toBe(a.of.word(M.Turn) >>> 0)
    expect(a.of.word(a.turn % 2 === 0 ? M.In : M.InNext)).toBe(1)
  }
  expect(turns).toContain(0xffff_ffff)
  expect(turns).toContain(0)
  b.call()
  expect(Array.from(b.of.data.subarray(HERE + 1, HERE + 9))).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
})

inRust("a sleeping thread is out, and takes the news before it may store", () => {
  const { a, b } = two()
  run(a.turns.before())
  a.turns.leave()
  expect(a.of.word(M.In) + a.of.word(M.InNext)).toBe(0)
  expect(() => a.turns.leave()).toThrow("not in")
  expect(() => a.turns.note(HERE, 1)).toThrow("not in")
  b.store(HERE + piece, 4)
  b.call()
  run(a.turns.enter())
  expect(() => run(a.turns.enter())).toThrow("in already")
  expect(a.of.data[HERE + piece]).toBe(4)
  const { turn } = a
  run(a.turns.before())
  expect(a.turn).toBe(turn + 1)
  a.program.note_turn.value = 0
  run(a.turns.after())
  expect(a.turn).toBe(turn + 1)
})

inRust("Brought is what the kernel said before the notes were read, and stays at a return", () => {
  const { system, a, b, ours, part } = two()
  a.call()
  a.store(HERE, 1)
  let hasStored = false
  let asked = 0
  // The turn goes on while the part is held, and a new store comes into a piece that nobody looks at again.
  system.held = () => {
    system.held = undefined
    asked = a.of.word(M.Turn)
    a.of.setWord(M.Turn, asked + 1)
    a.program.note_turn.value = asked + 1
    a.store(HERE + 3 * piece, 8)
    hasStored = true
  }
  run(a.turns.before())
  expect(hasStored).toBe(true)
  expect(a.of.row(ours).brought).toBe(asked)
  const { brought } = a.of.row(ours)
  b.store(HERE + 1, 2)
  b.call()
  run(a.turns.after())
  expect(a.of.row(ours).brought).toBe(brought)
  expect(a.of.row(ours).seen).toBe(system.bringsOf(part))
})

inRust("a second thread's note stays new for one turn more", () => {
  const { system, a, ours, part } = two()
  const sibling = a.of.sibling()
  run(sibling.turns.start())
  a.store(HERE, 1)
  run(a.turns.before())
  // The sibling is still in the first turn, so nobody can say more than that one.
  expect(a.of.row(ours).brought).toBe(INITIAL - 1)
  expect(a.turn).toBe(INITIAL + 1)
  a.store(HERE + 2 * piece, 5)
  sibling.store(HERE + 2 * piece + 1, 6)
  expect(a.of.notes[(HERE + 2 * piece) / piece]).toBe(INITIAL)
  a.call()
  expect(Array.from(system.file(part).subarray(2 * piece, 2 * piece + 2))).toEqual([5, 6])
  a.call()
  expect(a.of.row(ours).brought).toBe(INITIAL - 1)
})

inRust("a sibling's store during an exchange stays in the copy and goes out later", () => {
  const { system, a, b, part } = two()
  const sibling = a.of.sibling()
  run(sibling.turns.start())
  b.store(HERE + 8, 1, 1, 1)
  b.call()
  system.held = () => {
    system.held = undefined
    sibling.store(HERE + 9, 77)
    sibling.store(HERE + piece, 78)
  }
  a.call()
  expect(Array.from(a.of.data.subarray(HERE + 8, HERE + 11))).toEqual([1, 77, 1])
  sibling.call()
  expect(system.file(part)[9]).toBe(77)
  expect(system.file(part)[piece]).toBe(78)
})

inRust("a thread is alone only while no sibling is in, and that is asked with Busy", () => {
  const { system, a } = two()
  const sibling = a.of.sibling()
  const giveOne = (): boolean[] => {
    a.alone.length = 0
    a.store(HERE, 1)
    a.call()
    return Array.from(a.alone)
  }
  expect(giveOne()).toEqual([true])
  run(sibling.turns.start())
  expect(giveOne()).toEqual([false])
  sibling.turns.leave()
  expect(giveOne()).toEqual([true])
  system.held = () => {
    system.held = undefined
    run(sibling.turns.enter())
  }
  expect(giveOne()).toEqual([false])
})

inRust("a vector across two pieces or two parts goes over whole with one note", () => {
  const { system, a, part } = two()
  const next = a.of.map(PATH, a, { at: AT[1], offset: PAGE })
  const bytes = Array.from({ length: 16 }, (_, i) => i + 1)
  a.store(HERE + piece - 7, ...bytes)
  a.call()
  expect(Array.from(system.file(part).subarray(piece - 7, piece + 9))).toEqual(bytes)
  // The first piece of a part looks at the note in front of it.
  a.of.notes[AT[1] / piece - 1] = a.turn
  a.of.data.set(bytes.slice(0, 9), AT[1])
  a.call()
  expect(Array.from(system.file(next.part).subarray(0, 9))).toEqual(bytes.slice(0, 9))
})

inRust("what the kernel writes is noted with the turn after a sleep, in each piece", () => {
  const { system, a, part } = two()
  run(a.turns.before())
  a.turns.leave()
  const before = a.turn
  a.of.setWord(M.Turn, a.of.word(M.Turn) + 1)
  run(a.turns.enter())
  expect(a.turn).toBe(before + 1)
  a.turns.note(HERE + piece - 1, piece + 2)
  a.of.data.fill(4, HERE + piece - 1, HERE + 2 * piece + 1)
  a.turns.note(HERE + 3 * piece, 0)
  const start = HERE / piece
  expect(Array.from(a.of.notes.subarray(start, start + 4))).toEqual([
    before + 1,
    before + 1,
    before + 1,
    0,
  ])
  run(a.turns.after())
  a.call()
  expect(
    system
      .file(part)
      .subarray(piece - 1, 2 * piece + 1)
      .every((byte) => byte === 4),
  ).toBe(true)
  expect(() => a.turns.note(a.of.data.length - 1, 2)).toThrow(RangeError)
})

inRust("a program without notes gives each changed byte", () => {
  const system = new System()
  const a = system.program().thread({ hasNotes: false })
  run(a.turns.start())
  expect(a.of.word(M.Notes)).toBe(0)
  const { part } = a.of.map(PATH, a)
  a.store(HERE + 3 * piece + 1, 6)
  a.turns.note(HERE, 4)
  a.call()
  expect(system.file(part)[3 * piece + 1]).toBe(6)
  expect(system.bringsOf(part)).toBe(1n)
  a.call()
  expect(system.bringsOf(part)).toBe(1n)
})

inRust("a mapping for reading takes news and gives nothing", () => {
  const { system, a, b, part } = two()
  const read = a.of.map(PATH, a, { at: AT[2], offset: PAGE, isWritten: false })
  a.store(AT[2] + 1, 5)
  const other = b.of.map(PATH, b, { at: AT[2], offset: PAGE })
  expect(other.part).toBe(read.part)
  b.store(AT[2] + 2, 6)
  a.call()
  expect(system.bringsOf(read.part)).toBe(0n)
  b.call()
  a.call()
  expect(system.file(read.part)[1]).toBe(0)
  expect(a.of.data[AT[2] + 2]).toBe(6)
  expect(system.bringsOf(part)).toBe(0n)
})

inRust("Brought follows a quiet program before its turns are half the numbers ahead", () => {
  const { a, ours } = two()
  a.call()
  const { brought } = a.of.row(ours)
  a.call()
  expect(a.of.row(ours).brought).toBe(brought)
  a.turns.leave()
  a.of.setWord(M.Turn, brought + 2 ** 30 + 1)
  run(a.turns.enter())
  a.call()
  expect((a.of.word(M.Turn) - a.of.row(ours).brought) >>> 0).toBeLessThan(3)
})

inRust(
  "Busy of another Worker and a late buffer are waited for outside, then all is looked at",
  () => {
    const { system, a, b, part, theirs } = two()
    a.store(HERE, 1)
    const steps = a.turns.before()
    // The other program is in the middle of its own exchange while this one begins.
    b.store(HERE + 1, 2)
    system.held = () => {
      system.held = undefined
      expect(steps.next().value).toEqual({ kind: WaitFor.Busy, part, holder: OTHER + 1 })
    }
    expect(run(b.turns.exchange(theirs))).toBe(true)
    expect(system.busyOf(part)).toBe(0)
    system.late.add(part)
    expect(steps.next().value).toEqual({ kind: WaitFor.Buffer, part })
    expect(system.busyOf(part)).toBe(0)
    expect(steps.next().value).toEqual({ kind: WaitFor.Buffer, part })
    system.late.clear()
    expect(steps.next()).toEqual({ done: true, value: undefined })
    expect(Array.from(system.file(part).subarray(0, 2))).toEqual([1, 2])
    expect(a.of.data[HERE + 1]).toBe(2)
  },
)

inRust("a mapping that goes during a wait is left out, and the walk goes on behind it", () => {
  const { system, a, ours } = two()
  const second = a.of.map("second", a, { at: AT[1] })
  a.store(HERE, 1)
  a.store(AT[1], 2)
  system.late.add(ours.part).add(second.part)
  const gone: number[] = []
  run(a.turns.before(), ({ part }) => {
    if (gone.length > 0) return void system.late.clear()
    gone.push(part)
    a.of.unmap(part === ours.part ? ours : second)
  })
  const left = gone[0] === ours.part ? second : ours
  expect(system.file(left.part)[0]).toBe(left === second ? 2 : 1)
  expect(system.file(gone[0]!)[0]).toBe(0)
  const lost = gone[0] === ours.part ? ours : second
  expect(run(a.turns.exchange(lost))).toBe(false)
})

/** Numbers that are the same in each run. */
function dice(seed: number): (sides: number) => number {
  let state = seed
  return (sides) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
    return (state >>> 8) % sides
  }
}

inRust("whatever order two threads and another program take, each last store arrives", () => {
  for (let seed = 1; seed <= 12; seed++) {
    const { system, a, b, part } = two()
    const sibling = a.of.sibling()
    run(sibling.turns.start())
    const threads: readonly Thread[] = [a, sibling, b]
    const isIn = [true, true, true]
    const last = new Uint8Array(PAGE)
    const roll = dice(seed)
    // Each thread has bytes of its own in every vector and near every edge, so there is no race between them.
    const store = (who: number): void => {
      const at = roll(4) * piece + (roll(2) === 0 ? roll(32) : piece - 32 + roll(32))
      const mine = at - (at % threads.length) + who
      last[mine] = 1 + roll(255)
      threads[who]!.store(HERE + mine, last[mine]!)
    }
    let acting = 0
    // A thread stores nothing while it exchanges, but the others go on.
    system.held = () => {
      const who = roll(threads.length)
      if (who !== acting && isIn[who]) store(who)
    }
    for (let step = 0; step < 150; step++) {
      const who = (acting = roll(threads.length))
      const { turns } = threads[who]!
      const what = roll(6)
      if (!isIn[who]) {
        run(turns.enter())
        isIn[who] = true
      } else if (what < 3) store(who)
      else if (what === 3) {
        turns.leave()
        isIn[who] = false
      } else run(what === 4 ? turns.before() : turns.barrier())
    }
    system.held = undefined
    for (const [who, { turns }] of threads.entries()) if (!isIn[who]) run(turns.enter())
    for (let round = 0; round < 2; round++) for (const { turns } of threads) run(turns.barrier())
    expect(system.file(part)).toEqual(last)
    expect(a.of.data.slice(HERE, HERE + PAGE)).toEqual(last)
    expect(b.of.data.slice(HERE, HERE + PAGE)).toEqual(last)
  }
})
