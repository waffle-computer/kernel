/** Puts something in front of calls that the core in Rust makes, as a class of `Files` does for the one in TypeScript. */
import { type Around, type CoreModules, RustCore } from "../../../kernel/core/core.ts"
import { bindWorker } from "../../../kernel/core/host/bind.ts"
import { NO_BIRTH } from "../../../kernel/tables/layout.ts"
import { Condemned } from "../../../kernel/tables/process.ts"
import { addFeatures } from "../../../kernel/features.ts"
import { type Files, Kernel } from "../../../kernel/core.ts"
import { type Binding, comparison } from "../../../kernel/worker/task/binding.ts"
import type { WorkerSetup } from "../../../kernel/worker/join.ts"
import { Core, coreNamed } from "../core/builds.ts"
import { CheckedCore } from "../core/checked.ts"

/** The fixture uses a new set of tables for each boot, with one life of each Worker. */
export const BIRTH = 1

export type AnyRustCore = new (modules: CoreModules, around: Around) => RustCore
/** What a test gives a host for a core of its own. */
export interface OwnCore {
  readonly coreOf?: (modules: CoreModules, around: Around) => RustCore
}
/** `ownOf` gets the class for the build that this run has. Without a build in Rust there is nothing to put in its place. */
export function ownCore(ownOf: (OfBuild: AnyRustCore) => AnyRustCore): OwnCore {
  const core = coreNamed(process.env.LAB_CORE)
  if (core === Core.TYPESCRIPT) return {}
  const Own = ownOf(core === Core.RUST ? RustCore : CheckedCore)
  return { coreOf: (modules, around) => new Own(modules, around) }
}

export function fixtureBinding(
  setup: Pick<WorkerSetup, "memory" | "at" | "number" | "bell" | "birth">,
  modules: CoreModules | undefined,
  coreOf: OwnCore["coreOf"],
  files: (kernel: Kernel) => Files,
): Binding {
  const { memory, at, number, bell, birth } = setup
  if (modules) {
    if (!coreOf) throw new Error("no core for the Worker")
    const binding = bindWorker(setup, (around) => coreOf(modules, around))
    if (!binding) throw new Condemned("the Worker lost its start")
    return binding
  }
  addFeatures()
  const kernel = new Kernel(memory, at, number, bell)
  if (birth === NO_BIRTH || !kernel.isAllowed(birth))
    throw new Condemned("the Worker lost its start")
  return comparison(kernel, files(kernel))
}
