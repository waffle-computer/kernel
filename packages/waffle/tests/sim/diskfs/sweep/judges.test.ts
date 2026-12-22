import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WrongKind } from "./answer-sweep.js"
import { judgeAll } from "./judges.js"
import { SweptSide } from "./sweep-input.js"
import { SweepVerdict, type Case } from "./verdicts.js"

const wrong = { kind: WrongKind.BROKEN }
const plan = { life: 0, side: SweptSide.DRIVER, call: 0, wrong }
const TRIED: Case = { history: "files", plan, call: "driver sync", wrong: "broken" }

test("a process that never answers proves nothing about the checks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "waffle-sweep-"))
  try {
    const main = join(directory, "stalled.ts")
    await Bun.write(main, "setInterval(() => {}, 1000)")
    const [judged] = await judgeAll(main, [TRIED], 1, 100)
    expect(judged?.verdict).toBe(SweepVerdict.INCOMPLETE)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
