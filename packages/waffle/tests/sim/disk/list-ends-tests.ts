import { expect, test } from "bun:test"
import type { Subject, World } from "../engine.ts"
import { type Clock, Outcome } from "../outcome.ts"
import { HANG_MS } from "../seed-tests.ts"
import type { DiskWith } from "./defects.ts"
import { runSweep } from "./sweep-list.ts"
import { runTornPairs } from "./torn-pair-list.ts"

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

/** Comes after each run. */
interface Around {
  readonly after: (world: World) => void
}
const within = (subject: Subject, { after }: Around): Subject => ({
  ...subject,
  prepared: {
    ...subject.prepared,
    async run(world, input) {
      await subject.prepared.run(world, input)
      after(world)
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
