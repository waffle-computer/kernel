/** Python's modules, from the release's archive to where the program looks for them. */
const LIBRARY = "/usr/lib/python3.15"
const BLOCK = 512
const Kind = { File: "0", OldFile: "\0", Pax: "x" } as const
/** Where a tar header has its fields: from which byte, and how many. */
const Field = { Name: [0, 100], Size: [124, 12], Kind: [156, 1], Prefix: [345, 155] } as const
const OCTAL = 8
const decoder = new TextDecoder()

function text(tar: Uint8Array, at: number, [from, length]: readonly [number, number]): string {
  const bytes = tar.subarray(at + from, at + from + length)
  const zero = bytes.indexOf(0)
  return decoder.decode(zero < 0 ? bytes : bytes.subarray(0, zero))
}
/** `Lib` in the archive is the library, and what `sysconfig` wrote lies beside it. */
function placeOf(name: string): string {
  const inLibrary = name.startsWith("Lib/") ? name.slice(4) : name.slice(name.lastIndexOf("/") + 1)
  return `${LIBRARY}/${inLibrary}`
}
async function unzipped(archive: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const stream = new Blob([archive]).stream().pipeThrough(new DecompressionStream("gzip"))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

export type FileEntry = readonly [path: string, bytes: Uint8Array]
export async function pythonModules(archive: Uint8Array<ArrayBuffer>): Promise<FileEntry[]> {
  const tar = await unzipped(archive)
  const found: FileEntry[] = []
  let long: string | undefined
  for (let at = 0; at + BLOCK <= tar.length && tar[at] !== 0;) {
    const size = Number.parseInt(text(tar, at, Field.Size).trim() || "0", OCTAL)
    const kind = decoder.decode(tar.subarray(at + Field.Kind[0], at + Field.Kind[0] + 1))
    const prefix = text(tar, at, Field.Prefix)
    const short = text(tar, at, Field.Name)
    const name = long ?? (prefix ? `${prefix}/${short}` : short)
    const data = tar.subarray(at + BLOCK, at + BLOCK + size)
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK
    long = kind === Kind.Pax ? /\d+ path=([^\n]*)\n/.exec(decoder.decode(data))?.[1] : undefined
    if (kind === Kind.File || kind === Kind.OldFile)
      found.push([placeOf(name.replace(/^\.?\//, "")), data])
  }
  return found
}
