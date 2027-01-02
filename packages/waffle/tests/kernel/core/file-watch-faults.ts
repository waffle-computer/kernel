/**
 * Lets a file that closes keep the last of its watches, which a case of `file-watches.ts` has to notice:
 * `bun packages/waffle/tests/kernel/core/file-watch-faults.ts [FAULT...]`.
 */
import { join } from "node:path"
import { type Fault, tryFaults } from "./planted-faults.ts"

const faults: Readonly<Record<string, Fault>> = {
  "a closing file stops one watch too early": {
    file: "core/src/watches.rs",
    right: "if file.row().watches().is(0) {",
    wrong: "if file.row().watches().is(1) {",
    noticed: "a file closes that several epolls watch",
  },
}
tryFaults(join(import.meta.dir, "file-watches.ts"), faults)
