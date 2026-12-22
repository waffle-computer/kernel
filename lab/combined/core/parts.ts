/** The parts of the contract test, see `contract.ts`. */
import { fixedCases } from "./cases.ts"
import { general } from "./five.ts"
import { randomRun } from "./random.ts"
import { STOPS, stopEverywhere } from "./stops.ts"
import { versionOf } from "./version.ts"
import { stopClock } from "./world.ts"

const SEEDS = 6
const STEPS = 20_000
/** The stops take longest, so they are spread over several parts. */
const SHARES = 5
const count = (length: number, name: string): string[] => Array.from({ length }, (_, i) => `${name} ${i + 1}`)
export const PARTS: readonly string[] = ["cases 1"].concat(count(SHARES, "stops"), count(SEEDS, "random"))

/** Its report, and what is wrong. */
export interface PartResult { readonly text: string; readonly bad: readonly string[] }
export async function runPart(name: string, part: string): Promise<PartResult> {
  stopClock()
  const version = versionOf(name)
  await version.load?.()
  const [kind, number] = part.split(" ") as [string, string]
  if (kind === "cases") {
    const bad = fixedCases(version)
    return { text: "all fixed cases", bad }
  }
  if (kind === "random") {
    const { steps, kinds, bad } = randomRun(general, version, Number(number), STEPS)
    return { text: `${steps} random steps, ${Object.keys(kinds).length} kinds of answers`, bad }
  }
  const { steps, bad } = stopEverywhere(version, STOPS.filter((_, i) => i % SHARES === Number(number) - 1))
  return { text: `stopped ${steps} times`, bad }
}
export function show(where: string, part: string, { text, bad }: PartResult): void {
  console.log(where, part, bad.length === 0 ? `ok: ${text}` : `WRONG\n${bad.slice(0, 40).join("\n")}`)
}
