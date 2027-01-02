import { join } from "node:path"
import type { ThreadSuite } from "../../threads/suite.ts"
import { Observed } from "../programs/thread-errors.ts"

export const threadErrors: ThreadSuite<null> = {
  name: "thread-errors",
  program: join(import.meta.dir, "..", "programs", "thread-errors.ts"),
  always: [Observed.SAME],
  sometimes: [],
  mutants: [],
  changes: [],
  actors: 2,
  length: 10,
  limit: 1_000,
  holdups: { seeds: 0, actors: 0, odds: [0], oddsAtRisk: [0], ms: [1] },
  plan: () => null,
  actorsOf: () => 2,
  smaller: () => [],
}
