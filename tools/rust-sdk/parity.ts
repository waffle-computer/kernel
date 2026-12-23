import { readFileSync } from "node:fs"
import { join } from "node:path"

const FIXTURES = join(import.meta.dir, "../../packages/waffle/tests/fixtures")

/** The shell that popen starts. The Rust crate answers `sh -c` itself. */
export const POPEN_SHELL = "/bin/sh"

/** Each Rust parity mode and the C fixture whose `.expected` it prints. */
export const RUST_PARITY_MODES = {
  opath: "libc-opath-parity",
  statfs: "libc-statfs-parity",
  signals: "libc-signals-parity",
  clock: "libc-clock-parity",
  pty: "libc-pty-parity",
  limits: "libc-resource-limits",
  popen: "libc-popen",
  sched: "libc-sched-parity",
} as const
export type RustParityMode = keyof typeof RUST_PARITY_MODES

// The pty fixture's forked children need the continuation-fork profile, which the shared
// threads target the Rust crate builds for does not have.
const FORK_ONLY_LINE = /^(login_tty|forkpty|daemon)[ :]/

/** The lines the Rust crate prints in `mode`: its C fixture's, without the forked children. */
export function rustParityExpected(mode: RustParityMode): string {
  return readFileSync(join(FIXTURES, `${RUST_PARITY_MODES[mode]}.expected`), "utf8")
    .split("\n")
    .filter((line) => !FORK_ONLY_LINE.test(line))
    .join("\n")
}
