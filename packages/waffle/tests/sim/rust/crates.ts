/** Where the kernel's core in Rust is. */
import { join } from "node:path"

export const CRATES = join(import.meta.dir, "../../../../../crates/kernel")
/** The files in which the simulator changes something. */
export const Crate = {
  LOCK: join(CRATES, "ground/src/lock.rs"),
  UNDO: join(CRATES, "ground/src/undo.rs"),
  BURIAL: join(CRATES, "core/src/burial.rs"),
  CALLS: join(CRATES, "core/src/calls.rs"),
  ENDS: join(CRATES, "core/src/ends.rs"),
  PIPES: join(CRATES, "core/src/pipes.rs"),
  READS: join(CRATES, "core/src/reads.rs"),
  WRITES: join(CRATES, "core/src/writes.rs"),
  WAITS: join(CRATES, "core/src/waits.rs"),
  FILE_LOCKS: join(CRATES, "core/src/locks.rs"),
} as const
