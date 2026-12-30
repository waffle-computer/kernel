import { R } from "../../store/disk/root.ts"
import { checksum } from "../../store/log/checksum.ts"
import { PAGE } from "../../kernel/tables/store.ts"
import type { MemoryFile } from "./memory-file.ts"

const SUM_SEED = 1

/** The root record in this block, as if a build of another version had written it. */
export function makeNewer(file: MemoryFile, block: number): void {
  const words = new Int32Array(file.data.buffer, block * PAGE, R.SUM + 1)
  words[R.VERSION]!++
  words[R.SUM] = checksum(words, 0, R.SUM, SUM_SEED)
}
