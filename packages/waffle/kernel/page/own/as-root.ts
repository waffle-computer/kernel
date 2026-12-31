/** What the page does in the files for the system itself. */
import type { PageFiles } from "../page-files.ts"
import type { Refused } from "../../core.ts"
import { KernelError } from "../../tables/kernel-error.ts"

export class AsRoot {
  constructor(readonly files: PageFiles) {}

  /** Throws what the core can't make. */
  async made(making: Promise<Refused | undefined>): Promise<void> {
    const refused = await making
    if (refused) throw new KernelError(-refused.errno, refused.path)
  }
}
