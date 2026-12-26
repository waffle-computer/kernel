/** The program of the disk suites with the kernel's core in Rust. */
import { useCore } from "../disk/volume-program.ts"
import { type BuiltCore, coreInRust } from "./volume-calls.ts"

export * from "../disk/volume-program.ts"
/** Comes before the first volume. */
export const useRust = (built: BuiltCore): void => useCore(coreInRust(built))
