/**
 * Takes the mark of `reserved-pages.ts` away from each place that sets it, and lets a cut lose it too early. Each time the case for that
 * place has to fail: `bun packages/waffle/tests/kernel/core/reserved-faults.ts [FAULT...]`.
 */
import { join } from "node:path"
import { type Fault, tryFaults } from "./planted-faults.ts"

const SET = "note_reserved(edit, row);"
const faults: Readonly<Record<string, Fault>> = {
  "an allocation sets no mark": {
    file: "core/src/memory_files/allocate.rs",
    right: SET,
    wrong: "",
    noticed: "an allocation leaves pages behind the end",
  },
  "a growth sets no mark": {
    file: "core/src/mappings/backing.rs",
    right: SET,
    wrong: "",
    noticed: "a growth of a mapped file leaves pages behind the end",
  },
  "a loaded file gets no mark": {
    file: "core/src/disk/names.rs",
    right: "mode.with(mode_flag::RESERVED)",
    wrong: "mode",
    noticed: "a file with pages behind its end comes back from the disk",
  },
  "a part of a cut takes the mark away": {
    file: "core/src/pages.rs",
    right: "if may_have_more && left <= keep {",
    wrong: "if may_have_more {",
    noticed: "a cut in parts",
  },
}
tryFaults(join(import.meta.dir, "reserved-pages.ts"), faults)
