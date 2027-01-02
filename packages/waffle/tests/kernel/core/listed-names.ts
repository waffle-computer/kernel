/** Entries of a directory in the form of `fd_readdir`: made from names, and read again. Each character of a name is one byte. */
import { DIRENT } from "../../../kernel/core/area.ts"
import { FileType } from "../../../kernel/tables/files.ts"

export interface ListedName {
  /** Where a listing goes on behind it. */
  readonly cookie: number
  readonly file: number
  readonly name: string
  readonly type?: number
}
export function entriesOf(names: readonly ListedName[]): Uint8Array {
  const bytes = names.reduce((sum, { name }) => sum + DIRENT.NAME + name.length, 0)
  const entries = new Uint8Array(bytes)
  const view = new DataView(entries.buffer)
  let at = 0
  for (const { cookie, file, name, type = FileType.FILE } of names) {
    view.setBigUint64(at + DIRENT.GO_ON, BigInt(cookie), true)
    view.setBigUint64(at + DIRENT.FILE, BigInt(file), true)
    view.setUint32(at + DIRENT.NAME_BYTES, name.length, true)
    view.setUint32(at + DIRENT.TYPE, type, true)
    at += DIRENT.NAME
    for (const character of name) entries[at++] = character.charCodeAt(0)
  }
  return entries
}
/** The whole ones. The last one is cut when there was no more room. */
export function namesIn(entries: Uint8Array): ListedName[] {
  const view = new DataView(entries.buffer, entries.byteOffset, entries.length)
  const names: ListedName[] = []
  for (let at = 0; at + DIRENT.NAME <= entries.length;) {
    const end = at + DIRENT.NAME + view.getUint32(at + DIRENT.NAME_BYTES, true)
    if (end > entries.length) break
    names.push({
      cookie: Number(view.getBigUint64(at + DIRENT.GO_ON, true)),
      file: Number(view.getBigUint64(at + DIRENT.FILE, true)),
      name: String.fromCharCode(...entries.subarray(at + DIRENT.NAME, end)),
      type: view.getUint32(at + DIRENT.TYPE, true),
    })
    at = end
  }
  return names
}
