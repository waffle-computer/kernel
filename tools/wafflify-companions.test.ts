import { expect, test } from "bun:test"
import { InterruptProfile } from "../packages/waffle/core/interrupt-profile.ts"
import { loadWafflify } from "../packages/waffle/interrupt/wafflify-prepare.ts"
import { loadWafflifyCompanion } from "../packages/waffle/interrupt/wafflify.ts"
import { wafflifyExecutable } from "./program-wafflify.ts"
import {
  CompanionCheck,
  compareRecorded,
  Kind,
  Outcome,
  type Synthesize,
} from "./wafflify-companion-check.ts"
import { threadedFork } from "./wafflify-fork-fixture.ts"

const executable = wafflifyExecutable()
const synthesize = await loadWafflifyCompanion()
const prepare = await loadWafflify()
const fork = prepare(threadedFork, InterruptProfile.Supervised).bytes

/** A module with one struct type, which browsers accept and Wafflify does not admit. */
const UNADMITTED = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 3, 1, 0x5f, 0])

/** Enough that a random byte would now and then equal the one it replaces. */
const COPIES = 1500

/** Both builds with the same fault in what they return, so that they still agree. */
function checkWithFault(fault: (companion: Uint8Array) => Uint8Array): CompanionCheck {
  const faulty: Synthesize = (program) => {
    const run = synthesize(program)
    return { ...run, bytes: new Uint8Array(fault(run.bytes)) }
  }
  return new CompanionCheck(faulty, faulty, executable)
}

test("companions that both builds return whole pass", () => {
  const check = new CompanionCheck(synthesize, synthesize, executable)
  expect(check.compare(Kind.FIXTURE, "fork", fork)).toBe(Outcome.ACCEPTED)
  expect(check.finish()).toEqual({ fixture: { accepted: 1, refused: 0, trapped: 0 } })
})

test("a companion that both builds cut short fails", () => {
  const check = checkWithFault((companion) => companion.subarray(0, -1))
  expect(check.compare(Kind.FIXTURE, "a fork", fork)).toBe(Outcome.ACCEPTED)
  expect(() => check.finish()).toThrow(/0-a-fork\.companion\.wasm: .*unexpected end/)
})

test("a companion with a feature that only browsers accept fails", () => {
  expect(WebAssembly.validate(UNADMITTED)).toBe(true)
  const check = checkWithFault(() => UNADMITTED)
  expect(check.compare(Kind.FIXTURE, "a fork", fork)).toBe(Outcome.ACCEPTED)
  expect(() => check.finish()).toThrow(/0-a-fork\.companion\.wasm: .*gc/)
})

test("builds that return different bytes fail", () => {
  const check = new CompanionCheck(
    synthesize,
    () => ({ bytes: UNADMITTED, memoryBytes: 0 }),
    executable,
  )
  expect(() => check.compare(Kind.FIXTURE, "a fork", fork)).toThrow("a fork: accepted for a page")
})

test("recorded programs that are all refused fail", () => {
  const check = new CompanionCheck(synthesize, synthesize, executable)
  const programs = [{ name: "not prepared", program: threadedFork }]
  expect(() => compareRecorded(check, programs, 1)).toThrow("only 0 of 1 recorded programs")
})

test("an empty program has no byte to change", () => {
  const check = new CompanionCheck(synthesize, synthesize, executable)
  expect(() => check.compareChanged("nothing", new Uint8Array(), 4)).toThrow("nothing is empty")
  expect(check.finish()).toEqual({})
})

test("each changed copy differs from the program as it was given in one byte", () => {
  const seen: number[] = []
  const refuse: Synthesize = (program) => {
    seen.push(program.reduce((count, byte, at) => count + Number(byte !== fork[at]), 0))
    throw new WebAssembly.CompileError("refused")
  }
  const program = Buffer.from(fork)
  new CompanionCheck(refuse, refuse, executable).compareChanged("a fork", program, COPIES)
  // Both builds see each copy.
  expect(seen).toEqual(Array(2 * COPIES).fill(1))
  expect(new Uint8Array(program)).toEqual(new Uint8Array(fork))
})
