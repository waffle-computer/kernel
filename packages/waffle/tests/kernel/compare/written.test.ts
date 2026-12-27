/** The written answers are complete, and a case that does something else than what is written is found. The faults are in the case. */
import { afterAll, describe, expect, test } from "bun:test"
import { P } from "../core.ts"
import { chooseForFile, testSteps } from "../scene.ts"
import { answering, stopClock } from "../world.ts"
import { formatAnswers, notAsWritten, parseAnswers, readAnswers } from "./answers.ts"
import { type Case, open } from "./case.ts"
import { CASES, GROUPS } from "./cases.ts"
import type { Program } from "./program.ts"
import type { Version } from "./side.ts"
import { ON_LINUX } from "./linux/about.ts"
import { unnoticed } from "./noticed.ts"
import { tell } from "./written.ts"

await chooseForFile(afterAll)
const HANG_MS = 120_000
const version: Version = { name: "this one", core: { ...answering } }
const OTHER_MASK = 0o77
afterAll(stopClock())

describe("the files", () => {
  test("have an answer for each case and no other", async () => {
    const answers = await readAnswers()
    expect(Array.from(CASES.keys()).filter((name) => !answers.has(name))).toEqual([])
    expect(Array.from(answers.keys()).filter((name) => !CASES.has(name))).toEqual([])
  })
  test("say why Linux does something else, where a case says so", async () => {
    const answers = await readAnswers()
    for (const [name, { unlikeLinux }] of CASES) {
      const reasons = answers.get(name)!.linux.filter((line) => line.startsWith(ON_LINUX))
      expect(reasons).toEqual(unlikeLinux ? [ON_LINUX + unlikeLinux] : [])
    }
  })
  test("are read as they were written", () => {
    const [one, other] = Object.keys(GROUPS.process!) as [string, string]
    const answers = new Map([
      [
        one,
        {
          lines: ["pipe2 → 0", "with a disk:", "  + something more"],
          linux: [`${ON_LINUX}for a reason`, "  here:  one", "  Linux: another"],
        },
      ],
      [other, { lines: [], linux: [] }],
    ])
    expect(parseAnswers(formatAnswers("process", answers))).toEqual(answers)
  })
})

const umask = (p: Program, mask: number): void => p.kernel.setProc(p.task.slot, P.Umask, mask)
/** What the case shows with `call` in place of its own, against what it shows as it is. */
async function found(name: string, call: Case["call"]): Promise<string> {
  const tried = CASES.get(name)!
  const { lines } = await tell(tried, version)
  const { lines: others, bad } = await tell({ ...tried, call }, version)
  return bad.concat(notAsWritten(lines, others)).join("\n")
}
const pipe = CASES.get("make a pipe")!
type Fault = readonly [name: string, call: Case["call"], RegExp]
const FAULTS: Readonly<Record<string, Fault>> = {
  "nothing, when nothing is wrong": ["make a pipe", pipe.call, /^$/],
  "another answer": [
    "make a pipe",
    (p) => p.call("pipe2", { at: p.bytes.length }, 0),
    /^now: +pipe2 → EFAULT/m,
  ],
  "another word in the tables": [
    "make a pipe",
    (p) => {
      umask(p, OTHER_MASK)
      return pipe.call(p)
    },
    /^now: +root: umask 022 → 077$/m,
  ],
  "somebody who was not woken": [
    "send a signal",
    (p) => {
      const answer = CASES.get("send a signal")!.call(p)
      const [child] = p.children
      p.kernel.setProc(child!.slot, P.Wake, p.kernel.proc(child!.slot, P.Wake) - 1)
      return answer
    },
    /^written: wakes child 1 and Worker 2$/m,
  ],
  "a change that a stop does not take back": [
    "make a pipe",
    (p) => {
      const mask = p.kernel.proc(p.task.slot, P.Umask)
      umask(p, OTHER_MASK)
      const answer = pipe.call(p)
      umask(p, mask)
      return answer
    },
    /^now: +may stop with: root: umask 022 → 077/m,
  ],
  "tables that break a rule": [
    "make a pipe",
    (p) => {
      p.kernel.setProc(p.task.slot, P.Session, OTHER_MASK)
      return pipe.call(p)
    },
    /./,
  ],
}
describe("a wrong word in the tables", () => {
  test("changes what is told, or has its reason", async () => {
    expect((await unnoticed(version, pipe)).found).toEqual([])
  })
  test("is named when it does neither", async () => {
    const { found: missed } = await unnoticed(version, pipe, {})
    expect(missed).toContain("plain: undo: Note as it was before")
    expect(missed).toContain("plain: system: FileHint one more")
  })
})
describe("finds", () => {
  // Each case is stopped at its steps too, and without them it would say that it can't be.
  for (const [what, [name, call, text]] of Object.entries(FAULTS))
    testSteps(what, async () => expect(await found(name, call)).toMatch(text), HANG_MS)
  test("a preparation that fails", async () => {
    const prepare: Case["prepare"] = (p) => open(p, "/open/nothing")
    const told = tell({ ...pipe, prepare }, version)
    await expect(told).rejects.toThrow("path_open_mode answers ENOENT")
  })
})
