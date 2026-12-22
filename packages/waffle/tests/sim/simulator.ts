/** The parts of the simulator that this repository's suites use. */
export { ActorKilledError, type Actor } from "../../../../tools/waffle-sim/actor.ts"
export { OverrideDecisions, type Override } from "../../../../tools/waffle-sim/decisions.ts"
export { TICKS_PER_MS } from "../../../../tools/waffle-sim/events.ts"
export { buildProgram } from "../../../../tools/waffle-sim/program.ts"
export {
  prepareSubject,
  runCase,
  type RunReport,
  type Subject,
} from "../../../../tools/waffle-sim/run.ts"
export { fc, type Suite } from "../../../../tools/waffle-sim/suite.ts"
export { Verdict } from "../../../../tools/waffle-sim/trace.ts"
export type { World } from "../../../../tools/waffle-sim/world.ts"
