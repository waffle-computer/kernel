/** The program of the disk suites with the kernel's core in Rust. */
import { useCore } from "../disk/volume-program.ts"
import type { Check } from "./call-watch.ts"
import { type BuiltCore, coreInRust } from "./volume-calls.ts"

export * from "../disk/volume-program.ts"
/** Comes before the first volume. `endsCalls` when the page is ended in the middle of a call. Each access takes longer then. */
export const useRust = (built: BuiltCore, check: Check, endsCalls: boolean): void =>
  useCore(coreInRust({ ...built, paused: endsCalls ? built.paused : undefined }, check))
