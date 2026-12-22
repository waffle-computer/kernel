/** The parts of the simulator that this repository's suites use. */
export { ActorKilledError, type Actor } from "../../../../tools/waffle-sim/actor.ts"
export { Browser } from "../../../../tools/waffle-sim/browser/browser.ts"
export {
  ENTRY_SCRIPT,
  ScriptFate,
  type HeldScript,
} from "../../../../tools/waffle-sim/browser/scripts.ts"
export { TICKS_PER_MS } from "../../../../tools/waffle-sim/events.ts"
export {
  buildProgram,
  type Mutant,
  type Program,
  type StandIn,
} from "../../../../tools/waffle-sim/program.ts"
export { WorldProperty } from "../../../../tools/waffle-sim/properties.ts"
export { fc, type Suite } from "../../../../tools/waffle-sim/suite.ts"
export type { World } from "../../../../tools/waffle-sim/world.ts"
