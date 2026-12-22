/** The parts of the simulator that this repository's suites use. */
export { ActorKilledError, type Actor } from "../../../../tools/waffle-sim/actor.ts"
export {
  Browser,
  Engine,
  type BrowserOptions,
} from "../../../../tools/waffle-sim/browser/browser.ts"
export {
  StepFate,
  StorageCall,
  type StorageStep,
  type StorageWatch,
} from "../../../../tools/waffle-sim/browser/storage.ts"
export { ClientFiles } from "../../../../tools/waffle-sim/origin/origin.ts"
export { TICKS_PER_MS, type Tick } from "../../../../tools/waffle-sim/events.ts"
export { buildProgram, type Mutant, type Program } from "../../../../tools/waffle-sim/program.ts"
export { fc, type Suite } from "../../../../tools/waffle-sim/suite.ts"
export type { World } from "../../../../tools/waffle-sim/world.ts"
