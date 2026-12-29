import { expect, test } from "bun:test"
import { prepareSubject, runCase } from "../engine.ts"
import { HANG_MS } from "../seed-tests.ts"
import { savedInPart } from "./cases.ts"
import { OrderWitness, TornWitness } from "./checks.ts"
import { Survival } from "./medium.ts"
import { fates } from "./order.ts"
import { tornSuites } from "./suite.ts"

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
