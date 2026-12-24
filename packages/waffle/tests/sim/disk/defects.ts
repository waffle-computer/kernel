import { mutants, tornMutants } from "./mutants.ts"
import { type Mutant } from "../engine.ts"

const all = (mutants as readonly Mutant[]).concat(tornMutants)

/** The planted defects with these names, separated by commas. */
export function chosenDefects(names: string | undefined): readonly Mutant[] {
  if (names === undefined) return []
  return names.split(",").map((name) => {
    const defect = all.find((mutant) => mutant.name === name)
    if (defect) return defect
    throw new Error(`No defect ${name}, only: ${all.map(({ name }) => name).join(", ")}`)
  })
}
