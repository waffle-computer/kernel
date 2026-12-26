/** Puts something in front of calls that the core in Rust makes, as a class of `Files` does for the one in TypeScript. */
import { type Around, type CoreModules, RustCore } from "../../../kernel/core/core.ts"
import { Core, coreNamed } from "../core/builds.ts"
import { CheckedCore } from "../core/checked.ts"

export type AnyRustCore = new (modules: CoreModules, around: Around) => RustCore
/** What a test gives a host for a core of its own. */
export interface OwnCore {
  readonly coreOf?: (modules: CoreModules, around: Around) => RustCore
}
/** `ownOf` gets the class for the build that this run has. Without a build in Rust there is nothing to put in its place. */
export function ownCore(ownOf: (OfBuild: AnyRustCore) => AnyRustCore): OwnCore {
  const core = coreNamed(process.env.LAB_CORE)
  if (core === Core.TYPESCRIPT) return {}
  const Own = ownOf(core === Core.CHECKED ? CheckedCore : RustCore)
  return { coreOf: (modules, around) => new Own(modules, around) }
}
