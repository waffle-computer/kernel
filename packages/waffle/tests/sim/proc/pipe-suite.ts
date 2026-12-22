import { join } from "node:path"
import { fc, WorldProperty, type Suite } from "../simulator.ts"
import { CommandSite, interference, type Interference } from "./command-site.ts"
import { PipeCheck, PipeWitness } from "./pipe-checks.ts"
import { PipeModel } from "./pipe-model.ts"
import { JOB, Role, type PipeRound, type ReaderPlan, type WriterPlan } from "./pipe-plan.ts"
import { EndCheck } from "./runtime-end.ts"
import { buildRuntime } from "./runtime-programs.ts"

const PACKAGE = join(import.meta.dir, "..", "..", "..")

const peer = {
  pauseMs: fc.constantFrom(0, 0, 1, 10),
  killAfterMs: fc.option(fc.constantFrom(0, 5, 20, 100), { nil: undefined, freq: 3 }),
}

/** A pipe holds 65,536 bytes, and takes up to 4,096 at once or not at all. */
const writer: fc.Arbitrary<WriterPlan> = fc.record({
  ...peer,
  sizes: fc.array(fc.constantFrom(1, 100, 4096, 4097, 30_000, 70_000), {
    maxLength: 4,
    size: "max",
  }),
})

const reader: fc.Arbitrary<ReaderPlan> = fc.record({
  ...peer,
  size: fc.constantFrom(100, 4096, 20_000, 65_536, 100_000),
  stopsAfter: fc.option(fc.constantFrom(1, 5000, 60_000), { nil: undefined, freq: 3 }),
})

const round: fc.Arbitrary<PipeRound> = fc.record({
  writers: fc.array(writer, { minLength: 1, maxLength: 3, size: "max" }),
  readers: fc.array(reader, { minLength: 1, maxLength: 2, size: "max" }),
  readersFirst: fc.boolean(),
  keepMs: fc.constantFrom(0, 0, 10, 50),
})

interface Scenario extends Interference {
  readonly rounds: readonly PipeRound[]
}

const input: fc.Arbitrary<Scenario> = fc
  .tuple(fc.array(round, { minLength: 1, maxLength: 3, size: "max" }), interference)
  .map(([rounds, rest]) => ({ rounds, ...rest }))

/** A whole runtime whose one command makes pipes, and starts processes that write and read them. */
export const pipeSuite: Suite<Scenario> = {
  name: "proc-pipes",
  input,
  always: Object.values<string>(PipeCheck).concat(Object.values(EndCheck)),
  sometimes: Object.values(PipeWitness),
  delays: [0, 100, 5000],
  mutants: [
    {
      name: "the-last-bytes-go-with-their-writer",
      file: join(PACKAGE, "proc", "pipes.ts"),
      find: "const taken = this.state.sources.take(chunks, wanted, this)",
      replace: `if (this.state.eof()) return 0
      const taken = this.state.sources.take(chunks, wanted, this)`,
      caughtBy: PipeCheck.DATA,
    },
    {
      name: "an-empty-pipe-has-ended",
      file: join(PACKAGE, "proc", "pipes.ts"),
      find: "if (!nbytes) return ended ? 0 : -PipeErrno.AGAIN",
      replace: "if (!nbytes) return 0",
      caughtBy: PipeCheck.END_OF_FILE,
    },
    {
      name: "a-full-pipe-is-broken",
      file: join(PACKAGE, "proc", "pipes.ts"),
      find: "if (result > 0) this.state.signal()\n",
      replace:
        "if (result > 0) this.state.signal()\n    if (result === -PipeErrno.AGAIN) return -PipeErrno.PIPE\n",
      caughtBy: PipeCheck.BROKEN,
    },
    {
      name: "a-read-wakes-no-writer",
      file: join(PACKAGE, "proc", "pipes.ts"),
      find: "if (taken < asked) this.state.fellShort()\n        this.state.signal()",
      replace: "if (taken < asked) this.state.fellShort()",
      caughtBy: WorldProperty.PROGRESS,
    },
  ],
  async prepare(mutant) {
    const programs = await buildRuntime("pipe-worker.ts", mutant)
    return {
      fingerprint: programs.fingerprint,
      run: (world, scenario) => {
        const model = new PipeModel(scenario.rounds, (witness) => world.sometimes(witness))
        const site = new CommandSite(world, programs, model, PipeCheck, PipeWitness)
        const job = JSON.stringify({ role: Role.ROOT, rounds: scenario.rounds })
        return site.run({ [JOB]: job }, scenario)
      },
    }
  },
}
