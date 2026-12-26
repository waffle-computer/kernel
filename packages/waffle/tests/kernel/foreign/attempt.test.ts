import { expect, test } from "bun:test"
import { type Attempt, SECRET, wrongEnd } from "./attempt.ts"
import { ALL_CALLS, CALLS, seedOf } from "./calls.ts"

test("each call has numbers of its own", () => {
  expect(new Set(ALL_CALLS.map(seedOf)).size).toBe(ALL_CALLS.length)
})

const LINES = ["one 0", "two 0"]
const ENDED = "two 0\none 0\n"
const [FIRST, SECOND] = [0x01020304, -2]
const OWN = "\x04\x03\x02\x01\xfe\xff\xff\xff"
const quiet: Attempt = { name: "", programs: {}, ends: LINES }
const prints: Attempt = { ...quiet, own: new Set([FIRST, SECOND]) }
/** Without the last line, which has all that was printed. */
const wrong = (attempt: Attempt, out: string): string[] => wrongEnd(attempt, out).slice(0, -1)

test("a program may print what is in its memory, also around the lines of the script", () => {
  // It begins in the middle of a word, a line is within one, and a few short pieces are at the end.
  const printed = `${OWN.slice(3)}${OWN.repeat(99)}\x04\x03two 0\n\x02\x01${OWN}one 0\n${"\x04\xff".repeat(20)}`
  expect(wrongEnd(prints, printed)).toEqual([])
  expect(wrongEnd(prints, ENDED)).toEqual([])
})
test("nobody may print what is in the memory of somebody else", () => {
  const others = "\x05".repeat(100)
  expect(wrong(prints, `${OWN}${others}${OWN}${ENDED}`)).toEqual([
    `it printed 100 bytes too many: ${JSON.stringify(others)}`,
  ])
  expect(wrong(prints, `${ENDED}${OWN}${others}`)).toEqual([
    `it printed 100 bytes too many: ${JSON.stringify(others)}`,
  ])
  expect(wrong(prints, `${OWN}${SECRET}${OWN}${ENDED}`)).toEqual([
    "it printed what only the neighbour has",
  ])
})
test("a program that can't write to the script's output may print nothing", () => {
  expect(wrong(quiet, `${ENDED}\x04`)).toEqual(['it printed 1 bytes too many: "\\u0004"'])
})
test("each program must end as it should, and a failure shows all bytes", () => {
  const out = `one 0\n${OWN}two 99\n`
  const said = wrongEnd(prints, out)
  expect(said.slice(0, -1)).toEqual(['it did not print "two 0"'])
  const packed = Uint8Array.fromBase64(said.at(-1)!.split(" ").at(-1)!)
  expect(Buffer.from(Bun.gunzipSync(packed)).toString("latin1")).toBe(out)
})
test("the programs that can print say what their memory is made of", () => {
  const printing = CALLS.filter(({ own }) => own).map(({ name }) => name)
  expect(printing.length).toBeGreaterThan(0)
  expect(printing.every((name) => /\b(fd_)?write\b/.test(name))).toBe(true)
})
