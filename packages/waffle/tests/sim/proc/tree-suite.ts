import { join } from "node:path"
import { fc, WorldProperty, type Suite } from "../simulator.ts"
import { CommandSite, fatalSignals, interference, type Interference } from "./command-site.ts"
import { EndCheck } from "./runtime-end.ts"
import { buildRuntime } from "./runtime-programs.ts"
import { TreeCheck, TreeWitness } from "./tree-checks.ts"
import { TreeModel } from "./tree-model.ts"
import { NAME, PLAN, ROOT, StepKind, type Plan, type Step } from "./tree-plan.ts"

const PACKAGE = join(import.meta.dir, "..", "..", "..")
/** How many generations a process may have below it. */
const DEPTH = 2

const pause: fc.Arbitrary<Step> = fc.record({
  kind: fc.constant(StepKind.PAUSE),
  ms: fc.constantFrom(0, 1, 5, 20, 100, 500),
})
const wait: fc.Arbitrary<Step> = fc.record({ kind: fc.constant(StepKind.WAIT) })
const kill: fc.Arbitrary<Step> = fc.record({
  kind: fc.constant(StepKind.KILL),
  child: fc.nat({ max: 2 }),
  signal: fc.constantFrom(...fatalSignals),
  group: fc.boolean(),
})

function spawnOf(plan: fc.Arbitrary<Plan>): fc.Arbitrary<Step> {
  return fc.record({ kind: fc.constant(StepKind.SPAWN), plan, leads: fc.boolean() })
}

/** A process with up to `depth` generations below it. */
function planOf(depth: number): fc.Arbitrary<Plan> {
  const code = fc.integer({ min: 0, max: 255 })
  if (depth === 0) {
    const steps = fc.array(pause, { maxLength: 2, size: "max" })
    return fc.record({ steps, reaps: fc.constant(false), code })
  }
  const spawn = spawnOf(planOf(depth - 1))
  const step = fc.oneof(spawn, spawn, wait, kill, kill, pause)
  const steps = fc.array(step, { maxLength: 5, size: "max" })
  return fc.record({ steps, reaps: fc.boolean(), code })
}

/** The first process always has something to do. */
const plan: fc.Arbitrary<Plan> = fc
  .tuple(planOf(DEPTH), spawnOf(planOf(DEPTH - 1)))
  .map(([rest, first]) => ({ ...rest, steps: [first].concat(rest.steps) }))

interface Scenario extends Interference {
  readonly plan: Plan
}

const input: fc.Arbitrary<Scenario> = fc
  .tuple(plan, interference)
  .map(([tree, rest]) => ({ plan: tree, ...rest }))

/** A whole runtime whose one command starts processes that start, signal and wait for others. */
export const treeSuite: Suite<Scenario> = {
  name: "proc-tree",
  input,
  always: Object.values<string>(TreeCheck).concat(Object.values(EndCheck)),
  sometimes: Object.values(TreeWitness),
  delays: [0, 100, 5000],
  mutants: [
    {
      name: "a-group-leader-joins-its-parents-group",
      file: join(PACKAGE, "proc", "owner", "groups.ts"),
      find: "if (pgroup === 0) return { pgid: childPid, sid: parentSid }",
      replace: "if (pgroup === 0) return { pgid: parentPgid, sid: parentSid }",
      caughtBy: TreeCheck.KIN,
    },
    {
      name: "a-killed-child-hides-its-signal",
      file: join(PACKAGE, "proc", "abi", "waitid.ts"),
      find: "status: exit.code & 0x7f,",
      replace: "status: 0,",
      caughtBy: TreeCheck.WAIT,
    },
    {
      name: "an-ended-child-takes-no-signal",
      file: join(PACKAGE, "proc", "worker-client.ts"),
      find: "    if (this.isBooted()) return true\n",
      replace: "    if (readOutcome(target.signals.outcome)) return false\n",
      caughtBy: TreeCheck.CALLS,
    },
    {
      name: "a-command-ends-with-its-first-process",
      file: join(PACKAGE, "browser", "run-command.ts"),
      find: "if (owner.checkCommandJobCleanup(root, leader.job, exit !== null, this.jobStopped)) {",
      replace: `if (exit) return exit
      if (owner.checkCommandJobCleanup(root, leader.job, exit !== null, this.jobStopped)) {`,
      caughtBy: TreeCheck.END,
    },
    {
      name: "the-end-of-a-child-wakes-nobody",
      file: join(PACKAGE, "proc", "owner", "sigchld.ts"),
      find: "  wakeDirectory(root.directory)\n  const wokeExecutionParent",
      replace: "  const wokeExecutionParent",
      caughtBy: WorldProperty.PROGRESS,
    },
  ],
  async prepare(mutant) {
    const programs = await buildRuntime("tree-worker.ts", mutant)
    return {
      fingerprint: programs.fingerprint,
      run: (world, scenario) => {
        const model = new TreeModel(scenario.plan, (witness) => world.sometimes(witness))
        const site = new CommandSite(world, programs, model, TreeCheck, TreeWitness)
        return site.run({ [NAME]: ROOT, [PLAN]: JSON.stringify(scenario.plan) }, scenario)
      },
    }
  },
}
