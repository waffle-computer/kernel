import type { Mutant, Subject } from "../engine.ts"

/** The disk suite with the planted defects that have these names, separated by commas. */
export type DiskWith = (names?: string) => Promise<Subject>
export const nameOfCode = (names: string | undefined): string => names ?? "as it is"

/** Those of `all` with these names. */
export function chosenFrom<Defect extends Mutant>(
  all: readonly Defect[],
  names: string | undefined,
): readonly Defect[] {
  if (names === undefined) return []
  return names.split(",").map((name) => {
    const defect = all.find((mutant) => mutant.name === name)
    if (defect) return defect
    throw new Error(`No defect ${name}, only: ${all.map(({ name }) => name).join(", ")}`)
  })
}
