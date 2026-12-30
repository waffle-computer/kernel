import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { ATOMIC_FENCE } from "../../../../kernel/shared-memory/exchange/atomic.ts"
import { Ending, ThreadEnded } from "../../../../kernel/shared-memory/turns/steps.ts"
import { M } from "../../../../kernel/tables/layout.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import { AT, HOLE, PAGE, PAGES, run, System } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const [DATA, FLAG] = AT
const LOAD32 = 0x10
const LOAD64 = 0x11
const STORE32 = 0x17
const ADD32 = 0x1e
const CAS32 = 0x48
const NOTIFY_AND_WAITS = [0, 1, 2]

/** Two programs with a file of data and another one with a flag. */
function two() {
  const system = new System()
  const a = system.program().thread()
  const b = system.program(system.other).thread()
  const [ours, theirs] = [a, b].map((thread) => {
    run(thread.turns.start())
    const data = thread.of.map("data", thread, { at: DATA })
    const flag = thread.of.map("flag", thread, { at: FLAG })
    return { data, flag }
  })
  return { system, a, b, ours: ours!, theirs: theirs! }
}

function reasonOf(work: () => unknown): Ending {
  try {
    work()
  } catch (error) {
    if (error instanceof ThreadEnded) return error.reason
    throw error
  }
  throw new Error("the thread went on")
}

inRust("a flag in one file brings the data in another one", () => {
  const { system, a, b, ours } = two()
  a.store(DATA + 100, 42)
  expect(run(a.turns.atomic(STORE32, FLAG, 1n, 0n))).toBe(0n)
  expect(b.of.data[DATA + 100]).toBe(0)
  expect(run(b.turns.atomic(LOAD32, FLAG, 0n, 0n))).toBe(1n)
  expect(b.of.data[DATA + 100]).toBe(42)
  // The data comes when the load has already looked at its part, and has the part of the flag.
  let holds = 0
  system.held = (part) => {
    if (part !== ours.flag.part || holds++ > 0) return
    a.store(DATA + 101, 43)
    run(a.turns.before())
  }
  run(b.turns.atomic(LOAD32, FLAG, 0n, 0n))
  expect(holds).toBe(1)
  expect(b.of.data[DATA + 101]).toBe(43)
})

inRust("a fence gives everything and then takes everything", () => {
  const { a, b } = two()
  a.store(DATA, 1)
  expect(run(a.turns.atomic(ATOMIC_FENCE, 0, 0n, 0n))).toBe(0n)
  expect(run(b.turns.atomic(ATOMIC_FENCE, 0, 0n, 0n))).toBe(0n)
  expect(b.of.data[DATA]).toBe(1)
})

inRust("of two programs that store, fence and load, one sees the other's store", () => {
  // One of the two orders is that of the walk, which has then already passed the part that the other program gives.
  for (const [mine, others] of [
    [DATA, FLAG],
    [FLAG, DATA],
  ] as const) {
    const { system, a, b, ours } = two()
    const { part } = mine === DATA ? ours.data : ours.flag
    a.store(mine, 1)
    let holds = 0
    system.held = (taken) => {
      if (taken !== part || holds++ > 0) return
      b.store(others, 1)
      run(b.turns.atomic(ATOMIC_FENCE, 0, 0n, 0n))
    }
    run(a.turns.atomic(ATOMIC_FENCE, 0, 0n, 0n))
    expect(holds).toBe(1)
    expect(b.of.data[mine]).toBe(0)
    expect(a.of.data[others]).toBe(1)
  }
})

inRust("both programs count in one word of the file, and its neighbours stay", () => {
  const { system, a, b, ours } = two()
  a.store(FLAG + 4, 11)
  b.store(FLAG + 8, 12)
  const seen: bigint[] = []
  for (let i = 0; i < 6; i++)
    seen.push(run((i % 2 === 0 ? a : b).turns.atomic(ADD32, FLAG, 1n, 0n)))
  expect(seen).toEqual([0n, 1n, 2n, 3n, 4n, 5n])
  const words = new Uint32Array(system.file(ours.flag.part).buffer, 0, 3)
  expect(Array.from(words)).toEqual([6, 11, 12])
  expect(run(a.turns.atomic(CAS32, FLAG, 6n, 9n))).toBe(6n)
  expect(run(b.turns.atomic(CAS32, FLAG, 6n, 7n))).toBe(9n)
  expect(words[0]).toBe(9)
  expect(a.of.row(ours.flag).seen).toBe(a.of.row(ours.flag).brings - 1n)
  expect(system.busyOf(ours.flag.part)).toBe(0)
})

inRust(
  "an address that isn't aligned and an unknown instruction trap before anything happens",
  () => {
    const { system, a, ours } = two()
    a.store(DATA, 1)
    const turn = a.of.word(M.Turn)
    system.held = () => expect.unreachable("the instruction took a part")
    const wrong = [
      [LOAD32, FLAG + 2],
      [LOAD64, FLAG + 4],
      ...NOTIFY_AND_WAITS.map((opcode) => [opcode, FLAG]),
      [0x4f, FLAG],
    ] as const
    for (const [opcode, address] of wrong)
      expect(() => run(a.turns.atomic(opcode!, address!, 0n, 0n))).toThrow(WebAssembly.RuntimeError)
    expect(a.of.word(M.Turn)).toBe(turn)
    expect(system.bringsOf(ours.data.part)).toBe(0n)
    expect(system.bringsOf(ours.flag.part)).toBe(0n)
  },
)

inRust("a hole between mappings is the program's own memory", () => {
  const { system, a } = two()
  const turn = a.of.word(M.Turn)
  system.held = () => expect.unreachable("a private word took a part")
  a.store(DATA, 1)
  expect(run(a.turns.atomic(ADD32, HOLE, 5n, 0n))).toBe(0n)
  expect(run(a.turns.atomic(LOAD32, HOLE, 0n, 0n))).toBe(5n)
  expect(a.of.data[HOLE]).toBe(5)
  expect(a.of.word(M.Turn)).toBe(turn)
  const outside = [PAGES * PAGE, -4]
  for (const address of outside)
    expect(() => run(a.turns.atomic(LOAD32, address, 0n, 0n))).toThrow(WebAssembly.RuntimeError)
})

inRust(
  "a mapping for reading loads, and one that can store ends the program with the file as it was",
  () => {
    const { system, a, b, ours } = two()
    const place = { at: AT[2], offset: PAGE, isWritten: false }
    const read = b.of.map("flag", b, place)
    const word = system.file(read.part)
    word[0] = 6
    expect(run(b.turns.atomic(LOAD32, AT[2], 0n, 0n))).toBe(6n)
    b.store(DATA, 3)
    for (const [opcode, first] of [
      [STORE32, 1n],
      [ADD32, 0n],
      [CAS32, 99n],
    ] as const)
      expect(reasonOf(() => run(b.turns.atomic(opcode, AT[2], first, 0n)))).toBe(Ending.ReadOnly)
    expect(word[0]).toBe(6)
    expect(system.bringsOf(read.part)).toBe(0n)
    expect(system.busyOf(read.part)).toBe(0)
    expect(b.of.word(M.Torn)).toBe(0)
    a.call()
    expect(a.of.data[DATA]).toBe(3)
    expect(system.busyOf(ours.data.part)).toBe(0)
  },
)

inRust("after mprotect to reading the program neither stores nor gives anything", () => {
  const { system, a, ours } = two()
  a.of.onlyRead(ours.flag)
  expect(a.of.row(ours.flag).twin).toBeGreaterThan(0)
  a.store(FLAG + 4, 9)
  a.call()
  expect(system.file(ours.flag.part)[4]).toBe(0)
  expect(reasonOf(() => run(a.turns.atomic(ADD32, FLAG, 1n, 0n)))).toBe(Ending.ReadOnly)
  expect(run(a.turns.atomic(LOAD32, FLAG, 0n, 0n))).toBe(0n)
  expect(a.of.word(M.Torn)).toBe(0)
})

inRust("a sibling's store beside the word goes out with the instruction", () => {
  const { system, a, ours } = two()
  const sibling = a.of.sibling()
  run(sibling.turns.start())
  let holds = 0
  system.held = (part) => {
    if (part === ours.flag.part && holds++ === 0) sibling.store(FLAG + 5, 8)
  }
  expect(run(a.turns.atomic(ADD32, FLAG, 1n, 0n))).toBe(0n)
  expect(Array.from(system.file(ours.flag.part).subarray(0, 6))).toEqual([1, 0, 0, 0, 0, 8])
  expect(a.of.data[FLAG]).toBe(1)
  expect(a.of.data[FLAG + 5]).toBe(8)
})

inRust(
  "when a sibling unmaps the word during a wait, the instruction runs in private memory",
  () => {
    const { system, a, ours } = two()
    let waits = 0
    const steps = a.turns.atomic(ADD32, FLAG, 1n, 0n)
    system.late.add(ours.flag.part)
    const value = run(steps, () => {
      waits++
      a.of.unmap(ours.flag)
      system.late.clear()
    })
    expect(waits).toBe(1)
    expect(value).toBe(0n)
    expect(a.of.data[FLAG]).toBe(1)
    expect(system.bringsOf(ours.flag.part)).toBe(0n)
  },
)
