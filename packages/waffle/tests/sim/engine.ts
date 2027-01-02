/** The parts of the simulator that suites use. */
export { runCampaign } from "../../../../tools/waffle-sim/campaign.ts"
export { main, parseJobs, printCampaign } from "../../../../tools/waffle-sim/cli.ts"
export { type Actor, ActorKilledError } from "../../../../tools/waffle-sim/actor.ts"
export { TICKS_PER_MS } from "../../../../tools/waffle-sim/events.ts"
export type { BrowserGlobals } from "../../../../tools/waffle-sim/globals.ts"
export type { FakeLocks } from "../../../../tools/waffle-sim/origin/locks.ts"
export { OpfsClient } from "../../../../tools/waffle-sim/origin/opfs-handles.ts"
export type { FakeOpfsDirectory } from "../../../../tools/waffle-sim/origin/opfs.ts"
export { Origin } from "../../../../tools/waffle-sim/origin/origin.ts"
export { OriginTaskKind } from "../../../../tools/waffle-sim/origin/tasks.ts"
export { type Decisions, SeededDecisions } from "../../../../tools/waffle-sim/decisions.ts"
export { buildProgram, type Mutant, type Program } from "../../../../tools/waffle-sim/program.ts"
export { PropertyLedger, WorldProperty } from "../../../../tools/waffle-sim/properties.ts"
export { formatSeed, parseSeed, type Seed } from "../../../../tools/waffle-sim/random.ts"
export {
  prepareSubject,
  runCase,
  type RunReport,
  runSeed,
  type Subject,
} from "../../../../tools/waffle-sim/run.ts"
export { type AnySuite, openRunner } from "../../../../tools/waffle-sim/runner.ts"
export {
  fc,
  type PreparedSuite,
  type Suite,
  type SuiteMutant,
} from "../../../../tools/waffle-sim/suite.ts"
export { Policy } from "../../../../tools/waffle-sim/threads/control.ts"
export type { Dice } from "../../../../tools/waffle-sim/threads/dice.ts"
export type {
  Access,
  Case,
  Outcome,
  Pause,
  Switch,
} from "../../../../tools/waffle-sim/threads/lab.ts"
export { Op } from "../../../../tools/waffle-sim/threads/realm.ts"
export { judge, ThreadProperty, ThreadRunner } from "../../../../tools/waffle-sim/threads/runner.ts"
import type { ThreadSuite } from "../../../../tools/waffle-sim/threads/suite.ts"
export type { ThreadSuite }
/** What a suite checks, and how it is run. Whoever builds the core adds that, with the faults that are planted in it. */
export type Recipe<Plan> = Omit<ThreadSuite<Plan>, "mutants" | "wasm">
export { aloneOf } from "../../../../tools/waffle-sim/threads/wasm.ts"
export { JobKind } from "../../../../tools/waffle-sim/shard.ts"
export { describeDifference, type TracedRun, Verdict } from "../../../../tools/waffle-sim/trace.ts"
export {
  endOnSignals,
  MANY_MEMORIES,
  runInWorker,
} from "../../../../tools/waffle-sim/worker-process.ts"
export type { World } from "../../../../tools/waffle-sim/world.ts"
