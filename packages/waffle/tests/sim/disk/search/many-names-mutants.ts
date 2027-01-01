import { kernelFile } from "../sources.ts"
import { NamesCheck } from "./checks.ts"
import type { SearchMutant } from "./suite.ts"

/** In the TypeScript around the core. Those in the core are in `rust/name-faults.ts`. */
export const nameMutants: readonly SearchMutant[] = [
  {
    name: "one-name-stays-away-when-its-folder-comes",
    caughtBy: NamesCheck.ONCE,
    file: kernelFile("core", "disk", "names.ts"),
    find: "    const names = this.read(file)\n",
    replace: "    const names = this.read(file)?.slice(1)\n",
  },
]
