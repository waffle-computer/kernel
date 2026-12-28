/** The entries of a directory, as `fd_readdir` writes them into the memory of a program, in words. */
import { FT_DIR } from "../../../../kernel/abi/wire.ts"
import { bytesIn, digestOfText } from "./bytes.ts"

/** The place behind the entry, the number of its file, the length of its name and its type. These say where each of them ends. */
const ENTRY = { INO: 8, NAME_BYTES: 16, TYPE: 20, BYTES: 24 } as const

interface Entry {
  readonly name: string
  /** Of the file that it leads to. */
  readonly path: string
  readonly type: number
}
type PathOfNumber = (number: number) => string | undefined

/** Of a longer name only the beginning is told, and how long it is. Whoever compares two lists has to see each entry. */
const [LONG_NAME, BEGINNING] = [64, 16] as const
const shortName = (name: string): string =>
  name.length <= LONG_NAME
    ? name
    : `${name.slice(0, BEGINNING)}… (${name.length} letters #${digestOfText(name)})`
/** All of them are in one directory, so only one from elsewhere says of which file it is. */
const textOf = ({ name, path, type }: Entry, folder: string | undefined): string =>
  `${shortName(name)}${path === `${folder}/${name}` ? "" : ` = ${path}`} (${type})`
/** The number of a file that no name leads to tells which one it is. */
const fileOf = (pathOf: PathOfNumber, number: number): string => pathOf(number) ?? `file ${number}`

/** An entry that was cut off: its whole fields, and the bytes behind them. */
function partIn(bytes: Uint8Array, pathOf: PathOfNumber): string {
  const { byteOffset, length } = bytes
  const view = new DataView(bytes.buffer, byteOffset, length)
  const fields: readonly (readonly [number, () => string])[] = [
    [ENTRY.INO, () => `place ${view.getBigUint64(0, true)}`],
    [ENTRY.NAME_BYTES, () => fileOf(pathOf, Number(view.getBigUint64(ENTRY.INO, true)))],
    [ENTRY.TYPE, () => `a name of ${view.getUint32(ENTRY.NAME_BYTES, true)}`],
    [ENTRY.BYTES, () => `type ${view.getUint32(ENTRY.TYPE, true)}`],
  ]
  const whole = fields.filter(([end]) => end <= length)
  const rest = bytes.subarray(whole.at(-1)?.[0] ?? 0)
  const parts = whole.map(([, tell]) => tell()).concat(rest.length === 0 ? [] : bytesIn(rest))
  return `${length}${CUT}${parts.join(" ")}`
}
const CUT = " bytes more: "
const folderOf = (path: string): string => path.slice(0, path.lastIndexOf("/"))
/** The whole entries, and what there is of one that was cut off. */
export function entriesIn(bytes: Uint8Array, pathOf: PathOfNumber): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const parts: string[] = []
  let folder: string | undefined
  let at = 0
  while (at + ENTRY.BYTES <= bytes.length) {
    const from = at + ENTRY.BYTES
    const end = from + view.getUint32(at + ENTRY.NAME_BYTES, true)
    if (end > bytes.length) break
    const entry = {
      name: Array.from(bytes.subarray(from, end), (byte) => String.fromCharCode(byte)).join(""),
      path: fileOf(pathOf, Number(view.getBigUint64(at + ENTRY.INO, true))),
      type: view.getUint32(at + ENTRY.TYPE, true),
    }
    if (entry.path.endsWith(`/${entry.name}`)) folder ??= folderOf(entry.path)
    parts.push(`${view.getBigUint64(at, true)} ${textOf(entry, folder)}`)
    at = end
  }
  if (at < bytes.length) parts.push(partIn(bytes.subarray(at), pathOf))
  return parts.join(", ") || "nothing"
}

// ---- What two systems can both say of a list. ----
/** An entry begins with its place, and each system has places of its own. */
const PLACE = /^\d+ (?=\S)/
/** One that was cut off has the place first and then the number of its file, which each system gives as it likes too. */
const [PART, PLACE_IN_PART] = [/^(\d+) bytes more\b/, /(?<=^\d+ bytes more: )place \d+ ?/]
export const isCutOff = (entry: string): boolean => PART.test(entry)
export const bytesOfPart = (entry: string): number => Number(PART.exec(entry)?.[1] ?? 0)
export function entryOnBoth(entry: string): string {
  if (!isCutOff(entry)) return entry.replace(PLACE, "")
  const bytes = bytesOfPart(entry)
  return bytes < ENTRY.NAME_BYTES ? `${bytes} bytes more` : entry.replace(PLACE_IN_PART, "")
}
/** An entry that a directory has, for a list that may have it or not. */
export interface Listed {
  /** The whole one, as `entryOnBoth` leaves it. */
  readonly text: string
  /** Its first bytes, in the same way. */
  readonly start: (bytes: number) => string
  readonly bytes: number
}
/** All entries of a directory, with the types of those that have a name of their own there. */
export function entriesOf(folder: string, types: Readonly<Record<string, number>>): Listed[] {
  const own = Object.entries(types).map(([name, type]) => ({
    name,
    type,
    path: `${folder}/${name}`,
  }))
  const itself = [
    { name: ".", type: FT_DIR, path: folder },
    { name: "..", type: FT_DIR, path: folderOf(folder) || "/" },
  ]
  return itself.concat(own).map((entry) => ({
    text: textOf(entry, folder),
    bytes: ENTRY.BYTES + entry.name.length,
    start: (bytes) => entryOnBoth(partIn(written(entry).subarray(0, bytes), () => entry.path)),
  }))
}
function written({ name, type }: Entry): Uint8Array {
  const bytes = new Uint8Array(ENTRY.BYTES + name.length)
  const view = new DataView(bytes.buffer)
  view.setUint32(ENTRY.NAME_BYTES, name.length, true)
  view.setUint32(ENTRY.TYPE, type, true)
  bytes.set(new TextEncoder().encode(name), ENTRY.BYTES)
  return bytes
}
