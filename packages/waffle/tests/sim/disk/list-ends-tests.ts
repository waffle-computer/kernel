import { expect, test } from "bun:test"
import { type Subject, Verdict, type World } from "../engine.ts"
import { type Clock, Outcome } from "../outcome.ts"
import { HANG_MS } from "../seed-tests.ts"
import { type CaseName, cases } from "./cases.ts"
import type { DiskWith } from "./defects.ts"
import { knownIn, turnsWithKnown } from "./known-points.ts"
import { turnsBefore } from "./scenario.ts"
import { runSweep } from "./sweep-list.ts"
import { sweptTurns } from "./sweep-points.ts"
import { runTornPairs } from "./torn-pair-list.ts"
import { runInput, turnsOf } from "./trace.ts"

type List = typeof runSweep
interface Heard {
  readonly outcome: Outcome
  readonly said: string
}
async function heard(
  list: List,
  diskWith: DiskWith,
  args: readonly string[],
  clock: Clock = () => 0,
): Promise<Heard> {
  const lines: string[] = []
  const outcome = await list(diskWith, { args, clock, say: (line) => void lines.push(line) })
  return { outcome, said: lines.join("\n") }
}

/** Comes before and after each run. */
interface Around {
  readonly before?: (world: World) => void
  readonly after?: (world: World) => void
}
const within = (subject: Subject, { before, after }: Around): Subject => ({
  ...subject,
  prepared: {
    ...subject.prepared,
    async run(world, input) {
      before?.(world)
      await subject.prepared.run(world, input)
      after?.(world)
    },
  },
})
/** The lists ask first for the code whose runs only count. */
function whereCounting(diskWith: DiskWith, around: Around): DiskWith {
  let asked = 0
  return async (names) => {
    const subject = await diskWith(names)
    return asked++ === 0 ? within(subject, around) : subject
  }
}

/** By then every note is there. */
const FAILS_LATE: Around = {
  after: (world) => world.always("test.end", false, "the run fails after its last note", ""),
}
/** The step of the known points in this turn. */
const [SHORT_TURN, KNOWN_STEP] = ["wipe-is-lost/1", 4] as const
/** As if the turns had become so short that these steps don't come any more. */
const SHORTER: Around = {
  before: (world) => {
    const note = world.note.bind(world)
    world.note = (fact) =>
      note(
        typeof fact === "object" && fact !== null && "steps" in fact
          ? { ...fact, steps: KNOWN_STEP }
          : fact,
      )
  },
}
/** One second goes by with each run of the list, and none while it counts. */
function eachTakesASecond(diskWith: DiskWith): readonly [DiskWith, Clock] {
  let [asked, runs] = [0, 0]
  const after = (): void => void (runs += 1)
  const timed: DiskWith = async (names) => {
    const subject = await diskWith(names)
    return asked++ === 0 ? subject : within(subject, { after })
  }
  return [timed, () => runs * 1000]
}

const BROKEN = ["--event", "broken", "disk-stays-broken"] as const
const [POINTS, REFUSALS] = [50, 34] as const
const REFUSED = ["--refused", "--part", "0/400"] as const
/** The time is over with so many runs, once some are left and once in the last one. */
const LISTS: readonly (readonly [
  name: string,
  list: List,
  args: readonly string[],
  runs: number,
  parts: string,
])[] = [
  ["the sweep", runSweep, BROKEN, POINTS, "1 turns"],
  ["torn records", runTornPairs, REFUSED, REFUSALS, "1 beginnings"],
]

/** How the lists end on one core. */
export function testListEnds(core: string, diskWith: DiskWith): void {
  test.each(LISTS)(
    `${core}: %s fails with the run that counts, although that has all its notes`,
    async (_, list, args) => {
      const { outcome, said } = await heard(list, whereCounting(diskWith, FAILS_LATE), args)
      expect(said).toMatch(/the run that counts .*test\.end: the run fails after its last note/)
      expect(said).toContain("--show ")
      expect(outcome).toBe(Outcome.FAILED)
    },
    HANG_MS,
  )

  test(
    `${core}: a known point behind the last step of a turn is missed`,
    async () => {
      const [name] = SHORT_TURN.split("/")
      const args = ["--all", "--event", "broken", name!]
      const { outcome, said } = await heard(runSweep, whereCounting(diskWith, SHORTER), args)
      for (const event of ["broken", "broken-power"])
        expect(said).toContain(
          `${SHORT_TURN}/${event}/${KNOWN_STEP}  a known point was not visited, because ${event} comes at ${KNOWN_STEP} steps`,
        )
      expect(said).toContain("0 of 24 points fail, 2 other faults")
      expect(outcome).toBe(Outcome.FAILED)
    },
    HANG_MS,
  )
  test(
    `${core}: a sweep that the clock cuts off misses no known point`,
    async () => {
      const [timed, clock] = eachTakesASecond(whereCounting(diskWith, SHORTER))
      const args = ["--seconds", "5", "--event", "broken", "wipe-is-lost"]
      const { outcome, said } = await heard(runSweep, timed, args, clock)
      expect(said).not.toContain("not visited")
      expect(said).toContain("cut off after 0 of 3 turns")
      expect(outcome).toBe(Outcome.CUT_OFF)
    },
    HANG_MS,
  )
  test(
    `${core}: every turn has the steps of its known points`,
    async () => {
      const subject = await diskWith()
      const behind: string[] = []
      for (const place of turnsWithKnown) {
        const [name, index] = place.split("/")
        const { whole } = sweptTurns(cases[name as CaseName])[Number(index)]!
        const report = await runInput(subject, whole)
        expect([place, report.verdict]).toEqual([place, Verdict.PASSED])
        const { steps } = turnsOf(report)[turnsBefore(whole) + Number(index)]!
        const isBehind = (point: string): boolean => Number(point.split("/")[1]) >= steps
        behind.push(...knownIn(place).filter(isBehind))
      }
      expect(turnsWithKnown.length).toBeGreaterThan(0)
      expect(behind).toEqual([])
    },
    HANG_MS,
  )

  test.each(LISTS)(
    `${core}: %s says that the clock has cut it off`,
    async (_, list, args, runs, parts) => {
      const endsWith = async (seconds: number): Promise<Heard> => {
        const [timed, clock] = eachTakesASecond(diskWith)
        return heard(list, timed, ["--seconds", `${seconds}`].concat(args), clock)
      }
      // Over once more than so many seconds have gone by.
      const early = await endsWith(runs - 2)
      expect(early.said).toContain(`cut off after 0 of ${parts}`)
      expect(early.outcome).toBe(Outcome.CUT_OFF)
      const late = await endsWith(runs - 1)
      expect(late.said).toContain(`went through all ${parts}`)
      expect(late.outcome).toBe(Outcome.COMPLETE)
    },
    HANG_MS,
  )
}
