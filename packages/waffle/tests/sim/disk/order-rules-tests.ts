import { expect, test } from "bun:test"
import { type Decisions, prepareSubject, runCase, type SuiteMutant } from "../engine.ts"
import { HANG_MS } from "../seed-tests.ts"
import { discardedNumbers, forgottenNumbers, savedInPart } from "./cases.ts"
import { OrderCheck, OrderWitness, TornWitness } from "./checks.ts"
import { Known } from "./known.ts"
import { Survival } from "./medium.ts"
import { fates } from "./order.ts"
import { diskFile } from "./sources.ts"
import type { DiskSuite } from "./suite.ts"

const GAP_FORGETS = "file-numbers-come-back-after-a-gap"
/** After each power cut the tab saves three files. */
const threeCommits = (decisions: Decisions): Decisions => ({
  pick: (stream, options) => (stream === "commits" ? 1 : decisions.pick(stream, options)),
})

/** Once a start has left numbers out, the next one that finds a gap goes on from its root record and forgets the commits behind the gap. */
const secondGapForgets: SuiteMutant = {
  name: "file-numbers-come-back-after-a-second-gap",
  file: diskFile("loss.ts"),
  find: "nextFile: beyond(start.nextFile, loss.later.groups)",
  replace:
    "nextFile: start.nextFile > NUMBERS_LEFT_OUT ? start.nextFile : beyond(start.nextFile, loss.later.groups)",
  caughtBy: OrderCheck.GIVES,
}
/**
 * The power is cut three times. The first cut leads to the known fault, and then the tab saves three files. Of these commits the second
 * cut leaves the last one and, from the flush with the first one, the root record with the raised number. Then the tab saves one more.
 */
function onlyTheLastOfThree(): Decisions {
  const { ALL, NONE, ONLY } = Survival
  const everyOther = [
    [ALL, 0],
    [NONE, 0],
  ] as const
  const cuts = [
    { left: everyOther, commits: 1 },
    { left: [[ONLY, 4], [NONE, 0], ...everyOther], commits: 0 },
    { left: everyOther, commits: 0 },
  ] as const
  let cut = 0
  let kinds = fates(...cuts[0].left)
  return {
    pick: (stream, options) => {
      if (stream !== "commits") return kinds.pick(stream, options)
      const { commits } = cuts[cut]!
      cut = (cut + 1) % cuts.length
      kinds = fates(...cuts[cut]!.left)
      return commits
    },
  }
}

export function testOrderRules(
  orderSuite: DiskSuite,
  tornSuites: readonly [DiskSuite, DiskSuite],
): void {
  test(
    "a file may have the number of a discarded commit, but not one from a commit that can still be read",
    async () => {
      // One cut takes a whole set of commits. After the next one only the third commit of another set is left, with the same group number.
      const { ALL, NONE, ONLY } = Survival
      const kinds = [ALL, ONLY, ...Array.from({ length: 8 }, () => NONE), ALL]
      const play = async (fault?: string) => {
        const decisions = threeCommits(fates(...kinds.map((kind) => [kind, 0] as const)))
        const subject = await prepareSubject(orderSuite, fault)
        return (await runCase(subject, { seed: 0n, input: discardedNumbers, decisions })).violation
      }
      expect(await play()).toBeUndefined()
      const violation = await play(GAP_FORGETS)
      expect(violation?.property).toBe(OrderCheck.GIVES)
      expect(violation?.detail).toContain("/later-2 has number 4")
    },
    HANG_MS,
  )

  // When this is not reached any more, it is repaired. Then take it out of `known.ts`.
  test(
    "the number of a missing file comes back when a start has wiped a commit and nothing says how far the numbers were, which is known",
    async () => {
      const play = async (fault?: string) => {
        const decisions = threeCommits(fates([Survival.ALL, 0], [Survival.NONE, 0]))
        const subject = await prepareSubject(orderSuite, fault)
        return runCase(subject, { seed: 0n, input: forgottenNumbers, decisions })
      }
      const { violation, coverage } = await play()
      expect(violation).toBeUndefined()
      expect(coverage.sometimes[Known.NUMBERS_FORGOTTEN]).toBeGreaterThan(0)
      // Here the third new file of a start gets a number that a commit behind the gap still has.
      const broken = await play(GAP_FORGETS)
      expect(broken.violation?.property).toBe(OrderCheck.GIVES)
      expect(broken.coverage.sometimes[Known.NUMBERS_FORGOTTEN]).toBeUndefined()
    },
    HANG_MS,
  )

  test(
    "the number of a missing file may not come back once a commit that can be read has a higher one",
    async () => {
      const play = async (fault?: string) => {
        const subject = await prepareSubject({ ...orderSuite, mutants: [secondGapForgets] }, fault)
        return runCase(subject, {
          seed: 0n,
          input: forgottenNumbers,
          decisions: onlyTheLastOfThree(),
        })
      }
      const { violation, coverage } = await play()
      expect(violation).toBeUndefined()
      expect(coverage.sometimes[Known.NUMBERS_FORGOTTEN]).toBeGreaterThan(0)
      const broken = await play(secondGapForgets.name)
      expect(broken.violation?.property).toBe(OrderCheck.GIVES)
      // The first file after the first cut may have this number, and no file after the second one.
      expect(broken.violation?.detail).toContain("/later-0 has number 1048579")
      expect(broken.coverage.sometimes[Known.NUMBERS_FORGOTTEN]).toBeGreaterThan(0)
    },
    HANG_MS,
  )

  test(
    "the page may hear of a loss when only a part of a root record says that a commit was saved",
    async () => {
      // Before the torn record nothing goes. Then the cut takes the flush that brought the commit.
      const before = Array.from({ length: 18 }, () => [Survival.ALL, 0] as const)
      const decisions = fates(...before, [Survival.NONE, 0], [Survival.ALL, 0])
      const subject = await prepareSubject(tornSuites[1])
      const { violation, coverage } = await runCase(subject, {
        seed: 0n,
        input: savedInPart,
        decisions,
      })
      expect(violation).toBeUndefined()
      expect(coverage.sometimes[TornWitness.TORN_ROOT]).toBeGreaterThan(0)
      expect(coverage.sometimes[OrderWitness.GAP]).toBeGreaterThan(0)
    },
    HANG_MS,
  )
}
