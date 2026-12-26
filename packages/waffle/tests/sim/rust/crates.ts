/** Where the kernel's core in Rust is. */
import { join } from "node:path"

export const CRATES = join(import.meta.dir, "../../../../../crates/kernel")
/** The files in which the simulator changes something. */
export const Crate = {
  LOCK: join(CRATES, "ground/src/lock.rs"),
  UNDO: join(CRATES, "ground/src/undo.rs"),
  EDIT: join(CRATES, "ground/src/edit.rs"),
  ATTRIBUTES: join(CRATES, "core/src/attributes.rs"),
  BURIAL: join(CRATES, "core/src/burial.rs"),
  CALLS: join(CRATES, "core/src/calls.rs"),
  ENDS: join(CRATES, "core/src/ends.rs"),
  HELD: join(CRATES, "core/src/held.rs"),
  EPOLL: join(CRATES, "core/src/epoll.rs"),
  FILES: join(CRATES, "core/src/files.rs"),
  LOADS: join(CRATES, "core/src/loads.rs"),
  LONG_WRITES: join(CRATES, "core/src/long_writes.rs"),
  MASKS: join(CRATES, "core/src/masks.rs"),
  NEEDS: join(CRATES, "core/src/needs.rs"),
  SIGNALS: join(CRATES, "core/src/signals.rs"),
  PIPES: join(CRATES, "core/src/pipes.rs"),
  READS: join(CRATES, "core/src/reads.rs"),
  SAVES: join(CRATES, "core/src/saves.rs"),
  WRITES: join(CRATES, "core/src/writes.rs"),
  WAITS: join(CRATES, "core/src/waits.rs"),
  WATCHES: join(CRATES, "core/src/watches.rs"),
  FILE_LOCKS: join(CRATES, "core/src/locks.rs"),
  GROUPS: join(CRATES, "core/src/groups.rs"),
  TERMINALS: join(CRATES, "ground/src/tables/terminals.rs"),
  LINE: join(CRATES, "core/src/terminals/line.rs"),
  NOTES: join(CRATES, "core/src/terminals/notes.rs"),
  SCREENS: join(CRATES, "core/src/terminals/screen.rs"),
  SESSIONS: join(CRATES, "core/src/terminals/sessions.rs"),
  SETTINGS_CALLS: join(CRATES, "core/src/terminals/settings.rs"),
  SLAVE: join(CRATES, "core/src/terminals/slave.rs"),
  TERMINAL_CALLS: join(CRATES, "core/src/terminals/mod.rs"),
  TERMINAL_PAGE: join(CRATES, "core/src/terminals/page.rs"),
} as const
