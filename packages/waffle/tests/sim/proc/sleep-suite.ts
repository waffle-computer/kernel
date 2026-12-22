import { join } from "node:path"
import { fc, type Suite, WorldProperty } from "../simulator.ts"
import { EndCheck } from "./runtime-end.ts"
import { buildRuntime } from "./runtime-programs.ts"
import { troubles, wakeTrouble } from "./script-trouble.ts"
import { SleepCheck, SleepWitness } from "./sleep-checks.ts"
import { Act, End, Moment, SleepSite, type Scenario, type Step, type When } from "./sleep-site.ts"

const PACKAGE = join(import.meta.dir, "..", "..", "..")
const SLEEP = join(PACKAGE, "browser", "process-broker", "sleep")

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

const program = {
  idleMs: fc.constantFrom(0, 2, 20),
  restarts: fc.boolean(),
  other: fc.boolean(),
}

/** Anything at any time. */
const anything: fc.Arbitrary<Scenario> = fc.record({
  ...program,
  troubles,
  steps: fc.array(step, { minLength: 1, maxLength: 8, size: "max" }),
  end: fc.constantFrom(End.EXIT, End.EXIT, End.KILL, End.DISPOSE),
  endWhen: when,
})

/** What wakes a sleeper. */
const cause: fc.Arbitrary<Step> = fc.record({
  act: fc.constantFrom(Act.TYPE, Act.SIGNAL),
  moment: fc.constant(Moment.ASLEEP),
  ms: waits,
})

/** What may meet a Worker on its way to wake the program. */
const disturbance: fc.Arbitrary<Step> = fc.record({
  act: fc.constantFrom(Act.STOP, Act.STOP, Act.CONTINUE, Act.SIGNAL, Act.TYPE),
  moment: fc.constantFrom(Moment.WAKING, Moment.STUCK, Moment.NOW),
  ms: waits,
})

/** A wake that something gets in the way of. */
const disturbedWake: fc.Arbitrary<Scenario> = fc.record({
  ...program,
  troubles: fc.tuple(wakeTrouble),
  steps: fc.tuple(cause, disturbance, disturbance),
  end: fc.constantFrom(End.EXIT, End.EXIT, End.KILL, End.DISPOSE, End.DISPOSE),
  endWhen: fc.record({ moment: fc.constantFrom(Moment.STUCK, Moment.WAKING), ms: waits }),
})

const input = fc.oneof(anything, disturbedWake, disturbedWake)

/** A whole runtime whose one program sleeps whenever its terminal has nothing for it. */
export const sleepSuite: Suite<Scenario> = {
  name: "proc-sleep",
  input,
  always: Object.values<string>(SleepCheck).concat(Object.values(EndCheck)),
  sometimes: Object.values(SleepWitness),
  delays: [0, 100, 5000],
  mutants: [
    {
      name: "a-cancelled-wake-needs-a-name",
      file: join(SLEEP, "stop.ts"),
      find: "worker.retireWake()",
      replace: "worker.retireUnstarted()",
      caughtBy: EndCheck.DISPOSAL,
    },
    {
      name: "the-notifier-of-a-sleeper-stays",
      file: join(SLEEP, "stop.ts"),
      find: "    child.notifications?.dispose(),\n",
      replace: "",
      caughtBy: EndCheck.CLEAN,
    },
    {
      name: "a-cancelled-wake-is-reported",
      file: join(SLEEP, "lifecycle.ts"),
      find: "if (!attempt.events.failed) return",
      replace: 'if (!attempt.events.failed) return this.deps.host.report(Error("Cancelled"))',
      caughtBy: EndCheck.QUIET,
    },
    {
      name: "a-cancelled-wake-ends-the-program",
      file: join(SLEEP, "lifecycle.ts"),
      find: "if (!attempt.events.failed) return",
      replace: "if (!attempt.events.failed) return record.source.context.exit(1)",
      caughtBy: SleepCheck.END,
    },
    {
      name: "a-second-sleep-keeps-the-first-memory",
      file: join(SLEEP, "receipt.ts"),
      find: "receipt.snapshot = snapshot\n",
      replace: `snapshot.memory = this.first ??= snapshot.memory
    receipt.snapshot = snapshot
`,
      caughtBy: SleepCheck.LINES,
    },
    {
      name: "a-signal-is-sent-twice",
      file: join(PACKAGE, "browser", "process-broker", "signal-dispatch.ts"),
      find: "const result = await this.owners.signalJob(rootPid, job, signal)",
      replace: `await this.owners.signalJob(rootPid, job, signal)
      const result = await this.owners.signalJob(rootPid, job, signal)`,
      caughtBy: SleepCheck.SIGNALS,
    },
    {
      name: "a-signal-wakes-nobody",
      file: join(PACKAGE, "proc", "owner", "continuation", "sleep-epochs.ts"),
      find: "if (!record.pending && !signalPending(row.signals)) return",
      replace: "if (!record.pending) return",
      caughtBy: WorldProperty.PROGRESS,
    },
    {
      name: "a-failed-wake-is-the-last",
      file: join(SLEEP, "lifecycle.ts"),
      find: "if (!retry.signal.aborted) this.request(record.joinKey.pid)",
      replace: "",
      caughtBy: WorldProperty.PROGRESS,
    },
  ],
  async prepare(mutant) {
    const programs = await buildRuntime("program-worker.ts", mutant)
    return {
      fingerprint: programs.fingerprint,
      run: (world, scenario) => new SleepSite(world, programs, scenario).run(),
    }
  },
}
