import { join } from "node:path"
import fc from "fast-check"
import { buildProgram } from "../../program.ts"
import { WorldProperty } from "../../properties.ts"
import type { Suite } from "../../suite.ts"
import type * as tallyProgram from "../programs/tally.ts"

const PROGRAM = join(import.meta.dir, "..", "programs", "tally.ts")
const SUM = "tally.sum"

interface TallyInput {
  readonly amounts: readonly number[]
}

/** The smallest suite with something to find: concurrent additions to one total. */
export const tally: Suite<TallyInput> = {
  name: "tally",
  input: fc.record({ amounts: fc.array(fc.integer({ min: 0, max: 9 }), { maxLength: 8 }) }),
  always: [SUM],
  sometimes: ["tally.concurrent"],
  delays: [0, 20, 300],
  mutants: [
    {
      name: "split-add",
      file: PROGRAM,
      find: "total += amount",
      replace:
        "const before = total\n  await new Promise((resolve) => setTimeout(resolve, 1))\n  total = before + amount",
      caughtBy: SUM,
    },
    // Loses an amount like the first, but an addition of 9 waits until the run is out of events.
    {
      name: "stuck-add",
      file: PROGRAM,
      find: "total += amount",
      replace: `const before = total
  do {
    await new Promise((resolve) => setTimeout(resolve, 1))
  } while (amount === 9)
  total = before + amount`,
      caughtBy: SUM,
    },
    // Only few seeds come to this sum.
    {
      name: "rare-loss",
      file: PROGRAM,
      find: "total += amount",
      replace: "if (total !== 40) total += amount",
      caughtBy: SUM,
    },
    // As the kernel's lock does when somebody misuses it.
    {
      name: "stack-in-error",
      file: PROGRAM,
      find: "total += amount",
      replace: "throw new Error(`no memory\\n${new Error().stack}`)",
      caughtBy: WorldProperty.NO_UNHANDLED_ERROR,
    },
    // Never finishes, so no check of the run itself can name it.
    {
      name: "endless-add",
      file: PROGRAM,
      find: "total += amount",
      replace: "for (;;) total += amount",
      caughtBy: SUM,
    },
  ],
  async prepare(mutant) {
    const program = await buildProgram<typeof tallyProgram>(PROGRAM, mutant)
    return {
      fingerprint: program.fingerprint,
      async run(world, { amounts }) {
        const actor = world.spawn("tally", program)
        const adds = amounts.map((amount) => world.call(actor, "add", ({ add }) => add(amount)))
        if (adds.length > 1) world.sometimes("tally.concurrent")
        await Promise.all(adds)
        const sum = amounts.reduce((total, amount) => total + amount, 0)
        const read = await world.call(actor, "read", (exports) => exports.read())
        world.always(SUM, read === sum, "an amount was lost", `${read} instead of ${sum}`)
      },
    }
  },
}
