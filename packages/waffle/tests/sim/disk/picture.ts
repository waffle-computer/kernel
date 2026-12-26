export const EntryType = { FILE: "file", DIR: "directory", LINK: "link" } as const
export type EntryType = (typeof EntryType)[keyof typeof EntryType]

/** One name of a tree and what is behind it, as a program sees it. */
export interface Entry {
  readonly path: string
  readonly type: EntryType
  readonly mode: number
  /** How many names a file has. A directory's count says nothing that its entries do not. */
  readonly links: number
  readonly bytes: Uint8Array
  readonly target: string
  /** Of a file whose contents are not in the volume: what they are, and how long. */
  readonly elsewhere?: Elsewhere | undefined
  /** Pages that cannot be read. `bytes` has zeros there. */
  readonly lacks?: readonly number[] | undefined
}
export interface Elsewhere {
  readonly hash: string
  readonly size: number
}

/** Contents are compared for equality only, and most versions share most files. */
const digests = new WeakMap<Uint8Array, string>()

function digestOf(bytes: Uint8Array): string {
  const known = digests.get(bytes)
  if (known !== undefined) return known
  const digest = Bun.hash(bytes).toString(16)
  digests.set(bytes, digest)
  return digest
}

export function canonicalEntry({
  path,
  type,
  mode,
  links,
  bytes,
  target,
  elsewhere,
  lacks,
}: Entry): string {
  const head = `${path} ${type} ${mode.toString(8)}`
  if (type === EntryType.DIR) return head
  if (type === EntryType.LINK) return `${head} to ${target}`
  if (elsewhere)
    return `${head} with ${links} names, ${elsewhere.size} bytes elsewhere, ${elsewhere.hash}`
  const contents = `${head} with ${links} names, ${bytes.length} bytes ${digestOf(bytes)}`
  return lacks ? `${contents} without pages ${lacks.join(", ")}` : contents
}

export function pictureOf(lines: readonly string[]): string {
  return lines.toSorted().join("\n")
}

/** The lines only one of two pictures has. */
export function difference(expected: string, found: string): string {
  const [want, have] = [expected, found].map((picture) => picture.split("\n").filter(Boolean))
  const missing = want!.filter((line) => !have!.includes(line)).map((line) => `- ${line}`)
  const extra = have!.filter((line) => !want!.includes(line)).map((line) => `+ ${line}`)
  return missing.concat(extra).join("\n")
}
