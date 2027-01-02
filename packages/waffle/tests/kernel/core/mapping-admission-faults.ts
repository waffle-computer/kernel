/**
 * Has the kernel treat a file in a folder of the computer like something that nobody can map, or like one of its own store, which can't
 * be as long. The case for that in `mapping-admission.ts` has to fail: `bun packages/waffle/tests/kernel/core/mapping-admission-faults.ts`.
 */
import { join } from "node:path"
import { type Fault, tryFaults } from "./planted-faults.ts"

const IN_FOLDER = "Some(FileKind::Folder) => return Err("
const WINDOW = "let window = Window::new(self.offset, self.length)?;"
const faults: Readonly<Record<string, Fault>> = {
  "a file in a folder of the computer is no file": {
    file: "core/src/mappings/admission.rs",
    right: `${IN_FOLDER}Errno::ENOTSUP.into()),`,
    wrong: `${IN_FOLDER}Errno::ENODEV.into()),`,
    noticed: "a folder of the computer",
  },
  "the store's limit holds for a file in a folder of the computer": {
    file: "core/src/mappings/admission.rs",
    right: WINDOW,
    wrong: `${WINDOW} window.in_store()?;`,
    noticed: "a folder of the computer",
  },
}
tryFaults(join(import.meta.dir, "mapping-admission.ts"), faults)
