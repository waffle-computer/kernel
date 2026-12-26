import { join } from "node:path"
import type { SuiteMutant } from "../../suite.ts"
import { ThreadProperty } from "../../threads/runner.ts"
import type { ThreadSuite } from "../../threads/suite.ts"
import type { GatePlan } from "../programs/gate.ts"

const PROGRAM = join(import.meta.dir, "..", "programs", "gate.ts")
const ENTER = "if (holder === NOBODY) break"
const ADD = "words[Word.SUM]! += 1"
const WAKE = "if (Atomics.load(words, Word.SLEEPERS) > 0) Atomics.notify(words, Word.HOLDER, 1)"
const SIZES = "  sizes: [Word.COUNT * Int32Array.BYTES_PER_ELEMENT],\n"
const SUM = "    const sum = words[Word.SUM]!\n"
const NOBODY = "const NOBODY = 0\n"
const THROUGH = '    if (plan.isMortal && me === plan.adds.length) post(KEEPER, "through")\n'

function defect(name: string, caughtBy: string, find: string, replace: string): SuiteMutant {
  return { name, file: PROGRAM, find, replace, caughtBy }
}
/** The smallest suite with something to find in each way that a run can go wrong. */
export const gate: ThreadSuite<GatePlan> = {
  name: "gate",
  program: PROGRAM,
  always: ["gate.alone", "gate.sum", ThreadProperty.NO_ERROR, ThreadProperty.PROGRESS],
  sometimes: ["gate.slept", "gate.freed-for-another"],
  mutants: [
    defect(
      "look-then-take",
      "gate.alone",
      "    if (Atomics.compareExchange(words, Word.HOLDER, NOBODY, me) === NOBODY) return",
      `    if (Atomics.load(words, Word.HOLDER) === NOBODY) {
      Atomics.store(words, Word.HOLDER, me)
      return
    }`,
    ),
    defect(
      "add-outside",
      "gate.sum",
      `      ${ADD}\n      leave(words, me)`,
      `      leave(words, me)\n      ${ADD}`,
    ),
    defect("wake-nobody", ThreadProperty.PROGRESS, WAKE, ""),
    defect(
      "look-for-ever",
      ThreadProperty.PROGRESS,
      ENTER,
      `${ENTER}\n    while (holder !== me) Atomics.load(words, Word.HOLDER)`,
    ),
    defect(
      "throw",
      ThreadProperty.NO_ERROR,
      "      enter(words, me)\n",
      // A case with fewer actors goes wrong in another way, so that is no smaller case of the same mistake.
      `      enter(words, me)\n      if (me === 2) throw new Error(\`no place among \${plan.adds.length}\`)\n`,
    ),
    defect(
      "leave-a-rejection",
      ThreadProperty.NO_ERROR,
      THROUGH,
      `    void Promise.reject(new Error("nobody waits for this"))\n${THROUGH}`,
    ),
    // In these two nobody throws while the actors run, and yet the seed has to be named.
    defect(
      "throw-in-the-setup",
      ThreadProperty.NO_ERROR,
      SIZES,
      `${SIZES}  setUp(_memories, { adds }) {
    if (adds.length > 1) throw new Error(\`no gate for \${adds.length}\`)
  },
`,
    ),
    defect(
      "throw-in-a-check",
      ThreadProperty.NO_ERROR,
      SUM,
      `${SUM}    if (entered.length > 1) throw new Error(\`no sum of \${entered.length}\`)\n`,
    ),
    defect("go-past", ThreadProperty.NO_ERROR, ADD, `${ADD}\n      Array.from(words)`),
    // Takes the thread and never gives it back, so no check of the run itself can name it.
    defect("stand-still", ThreadProperty.PROGRESS, ENTER, `${ENTER}\n    for (;;);`),
  ],
  changes: [],
  actors: 4,
  length: 200,
  limit: 1_500,
  holdups: { seeds: 0.3, actors: 0.5, odds: [0.02, 0.2], oddsAtRisk: [0], ms: [1, 50] },
  plan: (dice) => ({
    adds: Array.from({ length: dice.between(1, 3) }, () => dice.between(1, 4)),
    isMortal: dice.chance(0.4),
  }),
  actorsOf: ({ adds }) => adds.length + 1,
  mortals: ({ adds, isMortal }) => (isMortal ? [adds.length] : []),
  smaller: ({ adds, isMortal }) =>
    adds
      .map((_, i): GatePlan => ({ adds: adds.toSpliced(i, 1), isMortal }))
      .filter((plan) => plan.adds.length > 0)
      .concat(isMortal ? { adds, isMortal: false } : [])
      .concat(
        adds.flatMap((count, i) => (count > 1 ? { adds: adds.with(i, count - 1), isMortal } : [])),
      ),
}
/** `checks` says how many runs were checked, this one included. */
const withCheck = (name: string, line: string): ThreadSuite<GatePlan> => ({
  ...gate,
  name,
  mutants: [],
  changes: [
    { name: "count-the-checks", file: PROGRAM, find: NOBODY, replace: `${NOBODY}let checks = 0\n` },
    {
      name: "throw-in-some-checks",
      file: PROGRAM,
      find: SUM,
      replace: `${SUM}    checks++\n    ${line}\n`,
    },
  ],
})
/** Its check throws the first time and never again, as when there is no memory for a moment. */
export const gateWithOneError = withCheck(
  "gate-with-one-error",
  'if (checks === 1) throw new Error("no memory")',
)
/** Its check always throws, and each time there is one more line after the first, as when a stack is deeper. */
export const gateWithAStack = withCheck(
  "gate-with-a-stack",
  'throw new Error("no memory" + "\\n    at the check".repeat(checks))',
)
