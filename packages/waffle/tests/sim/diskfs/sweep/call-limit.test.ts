import { expect, test } from "bun:test"
import {
  fc,
  OverrideDecisions,
  runCase,
  Verdict,
  type RunReport,
  type Suite,
  type World,
} from "../../simulator.js"
import { TestVolume } from "../oracle/harness.js"
import { AnswerSweep, MAX_CALLS_AFTER } from "./answer-sweep.js"
import { sweepDriver } from "./sweep-driver.js"
import { RunSweep, SweptSide, type SweepInput } from "./sweep-input.js"
import { ranFrom } from "./sweep.js"
import { casesIn, SweepVerdict, verdictOf } from "./verdicts.js"

const CALLS_PER_TICK = 1000

/** What the caller does once it has its first answer, which nothing checks. */
type Rest = (world: World, isRight: boolean, ask: () => void) => Promise<void>

/** Ask a volume for its last change, and go on as `rest` says. */
async function run(input: SweepInput, rest: Rest): Promise<RunReport> {
  const { driver } = await TestVolume.format()
  const right = driver.currentMutationSeq()
  const ask = async (world: World) => {
    const setup = new RunSweep(world, input).setup(0, SweptSide.DRIVER)!
    const volume = sweepDriver(driver, new AnswerSweep(setup))
    await rest(world, volume.currentMutationSeq() === right, () => volume.currentMutationSeq())
  }
  const suite: Suite = {
    name: "asking",
    input: fc.constant({}),
    always: [],
    sometimes: [],
    mutants: [],
    delays: [1],
    prepare: async () => ({ fingerprint: "asking", run: ask }),
  }
  const subject = { suite, prepared: await suite.prepare(), mutant: undefined }
  return runCase(subject, { seed: 1n, input, decisions: new OverrideDecisions([]) })
}

/** What the sweep makes of a first answer that is one too high. */
async function verdictFor(rest: Rest) {
  const control = await run({}, rest)
  expect(control.verdict).toBe(Verdict.PASSED)
  const { cases } = casesIn("asking", ranFrom(control))
  const tried = cases.find(({ plan, wrong }) => plan.call === 0 && wrong.includes("one higher"))!
  return verdictOf(tried, ranFrom(await run({ plan: tried.plan }, rest)))
}

/** Ask `count` times more, while the clock goes on. */
const askingAgain =
  (count: number): Rest =>
  async (world, _, ask) => {
    for (let asked = 0; asked < count; asked++) {
      if (asked % CALLS_PER_TICK === 0) {
        await new Promise<void>((resume) => world.schedule("tick", 1, resume))
      }
      ask()
    }
  }

test("a run that is stopped at the limit of calls catches nothing", async () => {
  expect(await verdictFor(askingAgain(MAX_CALLS_AFTER))).toEqual({ verdict: SweepVerdict.MISSED })
  const { verdict } = await verdictFor(askingAgain(MAX_CALLS_AFTER + 1))
  expect(verdict).toBe(SweepVerdict.OUT_OF_CALLS)
})

test("a run in which nothing can go on after the wrong answer catches it", async () => {
  const waiting: Rest = (_, isRight) => (isRight ? Promise.resolve() : new Promise(() => {}))
  expect(await verdictFor(waiting)).toEqual({ verdict: SweepVerdict.CAUGHT, by: "world.progress" })
})
