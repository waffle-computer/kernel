import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ProcessExitKind } from "../../packages/waffle/proc/types.ts"
import { Engine, Kernel } from "../../packages/waffle/tests/kernel/runner/names.ts"
import type { Plan } from "../../packages/waffle/tests/kernel/runner/plan.ts"
import { knownFor } from "../../packages/waffle/tests/kernel/suites/c-programs-known.ts"

const FIXTURES = join(import.meta.dir, "../../packages/waffle/tests/fixtures")

/** The shell that popen starts. The Rust crate answers `sh -c` itself. */
export const POPEN_SHELL = "/bin/sh"

/** The C oracle for each mode. Only a known C failure can change a line on Waffle. */
export const RUST_PARITY_MODES = {
  opath: { fixture: "libc-opath-parity" },
  statfs: {
    fixture: "libc-statfs-parity",
    lines: [["statfs: proc=1 devpts=1", "statfs: proc=1 devpts=0"]],
  },
  signals: { fixture: "libc-signals-parity", failure: "FAILED sigqueue rt (errno 52)" },
  clock: {
    fixture: "libc-clock-parity",
    // BOOTTIME reads sharedNow(). Only /proc/uptime subtracts the system's start time.
    lines: [
      [
        "uptime: agrees-with-boottime=1 idle-non-negative=1",
        "uptime: agrees-with-boottime=0 idle-non-negative=1",
      ],
    ],
  },
  pty: { fixture: "libc-pty-parity" },
  limits: {
    fixture: "libc-resource-limits",
    lines: [
      ["F_DUPFD 0 at soft 0: -1 EINVAL", "F_DUPFD 0 at soft 0: -1 EMFILE"],
      ["addopen at soft: EBADF", "addopen at soft: EMFILE"],
      ["addopen past soft: EBADF", "addopen past soft: EMFILE"],
    ],
  },
  popen: { fixture: "libc-popen" },
  sched: { fixture: "libc-sched-parity" },
} as const
export type RustParityMode = keyof typeof RUST_PARITY_MODES

// The pty fixture's forked children need the continuation-fork profile, which the shared
// threads target the Rust crate builds for does not have.
const FORK_ONLY_LINE = /^(login_tty|forkpty|daemon)[ :]/

/** The lines the Rust crate prints in `mode`: its C fixture's, without the forked children. */
export function rustParityExpected(mode: RustParityMode): string {
  return readFileSync(join(FIXTURES, `${RUST_PARITY_MODES[mode].fixture}.expected`), "utf8")
    .split("\n")
    .filter((line) => !FORK_ONLY_LINE.test(line))
    .join("\n")
}

// knownFor reads only these two fields of the C runner's plan.
const plan = { engine: Engine.Bun, kernel: Kernel.New } as Plan

export function waffleParityExpected(mode: RustParityMode) {
  const spec = RUST_PARITY_MODES[mode]
  const linux = rustParityExpected(mode)
  const code = "failure" in spec ? 1 : 0
  const exit = { kind: ProcessExitKind.EXITED, code, status: code }
  const result = { mode, exit, stopped: false, truncated: false, stderr: "", stdout: linux }
  if (!("lines" in spec) && !("failure" in spec)) return { result }

  const name = `linux/${spec.fixture}`
  const reason = knownFor(plan, name)
  assert(reason, `Remove the Rust difference for ${mode}. The C suite no longer lists ${name}.`)
  const lines = linux.split("\n")
  if ("failure" in spec) {
    assert(lines[0]?.startsWith("range: ") && lines[1]?.startsWith("queue: "), name)
    result.stdout = `${lines[0]}\n${spec.failure}\n`
  } else {
    for (const [expected, observed] of spec.lines) {
      const index = lines.indexOf(expected)
      assert(index >= 0 && index === lines.lastIndexOf(expected), `${name} needs one "${expected}"`)
      lines[index] = observed
    }
    result.stdout = lines.join("\n")
  }
  assert.notEqual(result.stdout, linux)
  const changes = "failure" in spec ? spec.failure : spec.lines.map(([, line]) => line).join(", ")
  return { result, known: `${mode} (${name}) ${reason}. Exit ${code}, ${changes}` }
}
