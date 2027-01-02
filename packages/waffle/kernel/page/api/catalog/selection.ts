/** A collection call can wait for the installer or a preceding call. Keep the membership and choices of this call. */
import type { PackageProgram, ProgramPackage, ProgramsOptions } from "../../types/programs.ts"
import type { Adapters } from "./adapters.ts"
import { identityOf } from "./definition.ts"
import { planOf, type ProgramPlan } from "./plan.ts"

export interface FamilyPlan {
  readonly name: string
  readonly identity: object
  readonly dispose: ProgramPackage["dispose"]
  readonly programs: readonly ProgramPlan[]
}
export interface Selection {
  readonly families: readonly FamilyPlan[]
  readonly plans: ReadonlyMap<PackageProgram, ProgramPlan>
  readonly names: readonly string[]
}
type Prepare = (program: PackageProgram) => ProgramPlan

/** A selection of an aggregate keeps the family of each selected program. */
function familiesOf(
  pkg: ProgramPackage,
  wanted: readonly PackageProgram[],
  prepare: Prepare,
): FamilyPlan[] {
  if (!wanted.length) return []
  if (pkg.packages)
    return pkg.packages.flatMap((part) =>
      familiesOf(
        part,
        part.programs.filter((program) => wanted.includes(program)),
        prepare,
      ),
    )
  return [
    {
      name: pkg.name,
      identity: identityOf(pkg),
      dispose: pkg.dispose,
      programs: wanted.map(prepare),
    },
  ]
}

export function selectionOf(
  targets: readonly (ProgramPackage | string)[],
  adapters?: Adapters,
  known?: (program: PackageProgram) => ProgramPlan | undefined,
): Selection {
  const plans = new Map<PackageProgram, ProgramPlan>()
  const prepare = (program: PackageProgram): ProgramPlan => {
    const plan = plans.get(program) ?? known?.(program) ?? planOf(program, adapters)
    plans.set(program, plan)
    return plan
  }
  const families = targets.flatMap((target) =>
    typeof target === "string" ? [] : familiesOf(target, target.programs, prepare),
  )
  return { families, plans, names: targets.filter((target) => typeof target === "string") }
}

export type Initial =
  | { readonly onDemand: Selection; readonly preload: Selection }
  | { readonly error: unknown }

/** Invalid startup packages reject programs.ready without preventing other commands from starting. */
export function initialSelection({
  onDemand = [],
  preload = [],
}: ProgramsOptions): Initial | undefined {
  if (!onDemand.length && !preload.length) return undefined
  try {
    const first = selectionOf(onDemand)
    return {
      onDemand: first,
      preload: selectionOf(preload, undefined, (program) => first.plans.get(program)),
    }
  } catch (error) {
    return { error }
  }
}
