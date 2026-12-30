/** The kernel's real tables, as small as they can be, because every run begins with all of them. */
import { Durable, Head } from "../../../kernel/tables/store.ts"
import { formatFiles, HandleField } from "../../kernel/core.ts"
import { G, WORD_BYTES } from "../../../kernel/tables/layout.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"

export const AT = kernelLayout({ pages: 64, processes: 32, pipes: 16, blocks: 32, rows: 64 })
export const TABLES_BYTES = AT.base * WORD_BYTES + AT.bytes
/** The words from which `Head` counts. The lock is among them. */
export const storeWords = (memory: SharedArrayBuffer): Int32Array =>
  new Int32Array(memory, AT.base * WORD_BYTES)
export const formatTables = (memory: SharedArrayBuffer): void => formatFiles(memory, AT, Durable.NO)

/** Of an open file. Its position takes two words. */
const HANDLE_FIELDS: Readonly<Record<number, string>> = {
  ...HandleField,
  [HandleField.POSITION + 1]: "upper half of POSITION",
}
/** What stands at a word of the whole memory, for traces that people read. */
export function nameOf(address: number): string {
  if (address < G.WORDS) return `kernel ${G[address] ?? address}`
  const word = address - AT.base
  if (word < 0) return `table word ${address}`
  if (word >= Head.RETIRED && word < Head.DISK_HOLD) return `RETIRED of ${word - Head.RETIRED}`
  if (word < Head.LOADS) return Head[word] ?? `store word ${word}`
  const inHandles = word - AT.handle
  if (inHandles >= 0 && word < AT.stays)
    return `handle ${Math.floor(inHandles / HandleField.WORDS)} ${HANDLE_FIELDS[inHandles % HandleField.WORDS]}`
  const noted = word - AT.undo
  return noted >= 0 && word < AT.inode ? `undo ${noted}` : `store word ${word}`
}
