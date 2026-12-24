/** Directories that the page keeps open for others, such as the one in which a server has its socket. */
import { OpenFlag, ROOT_INO } from "../../../core.ts"
import type { PageFiles } from "../../page-files.ts"
import type { DirectoryHandleLease } from "../../types/files.ts"
import { toStore } from "../files/paths.ts"
import { Steps } from "../files/steps.ts"

interface Lease {
  readonly handle: number
}

export class DirectoryHandles {
  private readonly steps: Steps
  private readonly open = new Set<Lease>()

  constructor(files: PageFiles) {
    this.steps = new Steps(files)
  }
  /** It stays the same directory, whatever happens to its name, until it is released. */
  lease(path: string): Promise<DirectoryHandleLease> {
    return this.steps.admit(async () => {
      const { files } = this.steps
      const name = toStore(path)
      const flags = OpenFlag.DIRECTORY | OpenFlag.PATH
      const handle = await this.steps.step(name, () => files.open(ROOT_INO, name, flags, 0))
      const lease = { handle }
      this.open.add(lease)
      return { handle, release: () => this.release(lease) }
    })
  }
  /** Only the end of the runtime can refuse it, and that closes all. */
  private release(lease: Lease): void {
    this.steps.admit(() => this.close(lease)).catch(() => {})
  }
  /** Once, because another file may have the number after that. */
  private async close(lease: Lease): Promise<void> {
    if (!this.open.delete(lease)) return
    await this.steps.step("", () => this.steps.files.close(lease.handle))
  }
  async end(): Promise<void> {
    await this.steps.end()
    for (const lease of Array.from(this.open)) await this.close(lease)
  }
}
