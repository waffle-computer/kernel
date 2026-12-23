/**
 * The tests of `fork`, `exit`, `wait` and pipes in Rust, which are too much for one part of the contract test. In a process:
 * `LAB_CORE=rust-checked bun lab/core-rust/hard-tests.ts noted | stopped [SHARE OF [NAME]] | together [FIRST_SEED COUNT STEPS]`.
 */
import type { PartResult } from "../combined/core/parts.ts"
import { stopClock } from "../combined/core/world.ts"
import { long, LONG_PART } from "./long.ts"
import { noted } from "./noted.ts"
import { stopped } from "./stopped.ts"
import { together } from "./together.ts"

const SHARES = 6
const SEEDS = 8
const STEPS = 1000
const count = (length: number, name: string): string[] => Array.from({ length }, (_, i) => `${name} ${i + 1}`)
/** For a browser, beside those of the contract test. */
export const HARD_PARTS: readonly string[] = ["noted 1"].concat(count(SHARES, "stopped"), count(SHARES, "together"))
/** Undefined for a part of the contract test. */
export async function runHard(part: string, choose: () => Promise<void>): Promise<PartResult | undefined> {
  if (part === LONG_PART) return long(choose)
  if (!HARD_PARTS.includes(part)) return undefined
  stopClock()
  const [kind, number] = part.split(" ") as [string, string]
  const share = Number(number) - 1
  if (kind === "together") return together(share * SEEDS + 1, SEEDS, STEPS, choose)
  await choose()
  return kind === "noted" ? noted() : stopped(share, SHARES)
}
