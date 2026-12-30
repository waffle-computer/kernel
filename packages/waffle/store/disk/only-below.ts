/** Which files go when one folder of the top directory goes. */
import { DentryField, DentryFlag, InodeField, NAME_LENGTH } from "../../kernel/tables/store.ts"
import { FileType, ROOT_INO } from "../../kernel/tables/files.ts"
import { TYPE_SHIFT } from "../log/records.ts"
import type { StoreWords } from "./unsaved.ts"

interface Name {
  readonly parent: number
  readonly child: number
  /** Where the store has it. */
  readonly row: number
}
function* namesIn({ w, at }: StoreWords): Iterable<Name> {
  for (let i = 1; i < at.dentries; i++) {
    const row = at.dentry + i * DentryField.WORDS
    const parent = w[row + DentryField.PARENT]!
    if (parent === 0 || (w[row + DentryField.LENGTH]! & DentryFlag.GONE) !== 0) continue
    yield { parent, child: w[row + DentryField.CHILD]!, row }
  }
}
/** For names that are short enough to be in the row itself. */
function isNamed(w: Int32Array, row: number, name: Uint8Array): boolean {
  if ((w[row + DentryField.LENGTH]! & NAME_LENGTH) !== name.length) return false
  const at = w.byteOffset + (row + DentryField.NAME) * Int32Array.BYTES_PER_ELEMENT
  const there = new Uint8Array(w.buffer, at, name.length)
  return name.every((byte, i) => byte === there[i])
}

/**
 * Says of a file or directory whether it is that folder, or can only be reached through it. A file with another name elsewhere stays, and
 * so may one whose names aren't all in memory.
 *
 * It takes no lock, as `hasUnsaved`. What is moved meanwhile counts as where it was or where it comes to.
 */
export function onlyBelow(store: StoreWords, name: string): (ino: number) => boolean {
  const { w, at } = store
  const word = (ino: number, field: InodeField): number =>
    w[at.inode + ino * InodeField.WORDS + field]!
  const bytes = new TextEncoder().encode(name)
  const folders = new Map([[ROOT_INO, false]])
  for (const { parent, child, row } of namesIn(store))
    if (parent === ROOT_INO && isNamed(w, row, bytes)) folders.set(child, true)

  const isBelow = (folder: number): boolean => {
    const known = folders.get(folder)
    if (known !== undefined) return known
    // While somebody moves folders, the way up could look like a circle.
    folders.set(folder, false)
    const answer = isBelow(word(folder, InodeField.PARENT))
    folders.set(folder, answer)
    return answer
  }
  /** How many names each file has there. */
  const names = new Map<number, number>()
  for (const { parent, child } of namesIn(store))
    if (isBelow(parent)) names.set(child, (names.get(child) ?? 0) + 1)

  return (ino) => {
    if (word(ino, InodeField.MODE) >>> TYPE_SHIFT === FileType.DIR) return isBelow(ino)
    return (names.get(ino) ?? 0) >= word(ino, InodeField.NLINK)
  }
}
