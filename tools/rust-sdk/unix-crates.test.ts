import { describe, test } from "bun:test"
import { TEST_CAP_MS } from "./caps.ts"
import { checkPorts } from "./port-project.ts"

function output(allocation: string) {
  return `chrono 1970-01-01T05:45:00+05:45
nix ENOENT 31 signals
nix events
nix children
allocation ${allocation}
walkdir tree
walkdir tree/link
walkdir tree/sub
walkdir tree/sub/file
rayon 499500
`
}

describe("chrono, nix and walkdir use Unix clocks, descriptors and directories", () => {
  for (const threads of [false, true]) {
    test(
      threads ? "with shared memory" : "with private memory",
      () =>
        checkPorts({
          directory: "unix-crates",
          ports: [
            "chrono@0.4.46",
            "nix@0.32.0",
            "num_cpus@1.17.0",
            "tokio@1.55.1",
            "walkdir@3.1.1",
          ],
          host: output("ok"),
          guest: output("ENOSYS"),
          threads,
        }),
      TEST_CAP_MS,
    )
  }
})
