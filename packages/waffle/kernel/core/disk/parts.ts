/** What a disk Worker does in the tables, in the language in which its page has the core. */
import { inTypeScript } from "../../../store/disk/helpers.ts"
import { type CoreModules, diskFrom, type DiskParts, type Kernel } from "../../core.ts"

export const partsOf = (core: CoreModules | undefined, kernel: Kernel): DiskParts =>
  diskFrom(core, kernel)?.() ?? {
    make: inTypeScript,
    answered: () => kernel.wakeDiskWaiters(),
  }
