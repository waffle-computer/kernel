import { type Part, seedsOf } from "../long-run.ts"
import { partSuites } from "./suites.ts"

const SEEDS = 50_000

export const partParts: readonly Part[] = partSuites.map((suite) => seedsOf(suite, SEEDS))
