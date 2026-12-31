/** The note that the core in Rust leaves when it finds a broken table, as a test writes it for a Worker. */
import { BrokenWord } from "../../../kernel/core/shared-numbers.ts"
import { G } from "../../../kernel/tables/layout.ts"
import type { TableOwner } from "../../../kernel/core/host/table-owner.ts"

/** `ground::Place`, and any row. */
const [ENTRY_WITHOUT_CHILD, ROW] = [1, 7] as const
/** What the page says of it. */
export const BROKEN = `Broken kernel table: entry without child at row ${ROW}`

/** Wakes nobody: whoever looks next finds it. */
export function noteBroken({ words }: Pick<TableOwner, "words">): void {
  Atomics.store(words, G.Broken, (ROW << BrokenWord.PLACE_BITS) | ENTRY_WITHOUT_CHILD)
}

/** So long nothing happens by itself. */
const QUIET_MS = 20
/** What nobody has caught while `work` went on, and shortly after it. */
export async function uncaughtIn(work: () => Promise<void>): Promise<string[]> {
  const uncaught: string[] = []
  const hear = (reason: unknown): void => void uncaught.push(String(reason))
  process.on("unhandledRejection", hear)
  try {
    await work()
    await Bun.sleep(QUIET_MS)
    return uncaught
  } finally {
    process.off("unhandledRejection", hear)
  }
}
