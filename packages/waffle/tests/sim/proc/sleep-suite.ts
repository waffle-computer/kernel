import { join } from "node:path"
import { fc, type Suite } from "../simulator.ts"
import { buildRuntime } from "./runtime-programs.ts"
import { troubles } from "./script-trouble.ts"
import { SleepCheck, SleepWitness } from "./sleep-checks.ts"
import { Act, End, Moment, SleepSite, type Scenario, type Step, type When } from "./sleep-site.ts"

const PACKAGE = join(import.meta.dir, "..", "..", "..")

/** Messages take up to 5 ms, and a wake takes some ten of them. */
const waits = fc.constantFrom(0, 0, 1, 3, 10, 30, 80)

const when: fc.Arbitrary<When> = fc.record({
  moment: fc.constantFrom(Moment.ASLEEP, Moment.NOW, Moment.NOW, Moment.WAKING, Moment.STUCK),
  ms: waits,
})

const step: fc.Arbitrary<Step> = fc.record({
  act: fc.constantFrom(
    Act.TYPE,
    Act.TYPE,
    Act.STOP,
    Act.CONTINUE,
    Act.SIGNAL,
    Act.TYPE,
    Act.CONTINUE,
    Act.ARRIVE,
  ),
  moment: fc.constantFrom(Moment.ASLEEP, Moment.NOW, Moment.NOW, Moment.WAKING, Moment.STUCK),
  ms: waits,
})

const input: fc.Arbitrary<Scenario> = fc.record({
  idleMs: fc.constantFrom(0, 2, 20),
  restarts: fc.boolean(),
  troubles,
  steps: fc.array(step, { minLength: 1, maxLength: 8, size: "max" }),
  end: fc.constantFrom(End.EXIT, End.EXIT, End.KILL, End.DISPOSE),
  endWhen: when,
})

/** A whole runtime whose one program sleeps whenever its terminal has nothing for it. */
export const sleepSuite: Suite<Scenario> = {
  name: "proc-sleep",
  input,
  always: Object.values(SleepCheck),
  sometimes: Object.values(SleepWitness),
  delays: [0, 100, 5000],
  mutants: [
    {
      name: "worker-names-itself-with-its-code",
      file: join(PACKAGE, "browser", "preview1-worker.ts"),
      find: "if (lifetime) named ??= nameWorker(lifetime)",
      replace:
        'if (lifetime) named ??= import("./worker.js").then(() => nameWorker(lifetime), () => false)',
      caughtBy: SleepCheck.DISPOSAL,
    },
  ],
  async prepare(mutant) {
    const programs = await buildRuntime(mutant)
    return {
      fingerprint: programs.fingerprint,
      run: (world, scenario) => new SleepSite(world, programs, scenario).run(),
    }
  },
}
