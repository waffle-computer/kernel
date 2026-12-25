/** What Workers have compiled from files before anybody started it. Workers that start later hear of it. */
import type { CompiledFile } from "../worker/program.ts"

/** No Worker keeps more of them. */
const MOST = 32

export class CompiledFiles {
  private readonly byKey = new Map<string, CompiledFile>()

  /** The one that nobody has wanted for longest gives way. */
  add(file: CompiledFile): void {
    const { byKey } = this
    byKey.delete(file.key)
    byKey.set(file.key, file)
    const [oldest] = byKey.keys()
    if (oldest !== undefined && byKey.size > MOST) byKey.delete(oldest)
  }
  all(): readonly CompiledFile[] {
    return Array.from(this.byKey.values())
  }
}
