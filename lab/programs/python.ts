/** Python's modules, from the release's archive to where the tree has them. */
const LIBRARY = "/usr/lib/python3.15"
export const PYTHON_PATH = LIBRARY
const BLOCK = 512
const Kind = { FILE: "0", OLD_FILE: "\0", PAX: "x" } as const
const decoder = new TextDecoder()

function field(tar: Uint8Array, from: number, length: number): string {
  const bytes = tar.subarray(from, from + length)
  const zero = bytes.indexOf(0)
  return decoder.decode(zero < 0 ? bytes : bytes.subarray(0, zero))
}
/** Where a file of the archive goes. `Lib` is the library, and what `sysconfig` wrote lies beside it. */
const placeOf = (name: string): string => (name.startsWith("Lib/") ? `${LIBRARY}/${name.slice(4)}` : `${LIBRARY}/${name.slice(name.lastIndexOf("/") + 1)}`)

export async function pythonModules(archive: Uint8Array<ArrayBuffer>): Promise<[path: string, bytes: Uint8Array][]> {
  const tar = new Uint8Array(await new Response(new Blob([archive]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer())
  const found: [string, Uint8Array][] = []
  let long: string | undefined
  for (let at = 0; at + BLOCK <= tar.length && tar[at] !== 0; ) {
    const size = Number.parseInt(field(tar, at + 124, 12).trim() || "0", 8)
    const kind = String.fromCharCode(tar[at + 156]!)
    const prefix = field(tar, at + 345, 155)
    const name = long ?? (prefix ? `${prefix}/${field(tar, at, 100)}` : field(tar, at, 100))
    const data = tar.subarray(at + BLOCK, at + BLOCK + size)
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK
    long = kind === Kind.PAX ? /\d+ path=([^\n]*)\n/.exec(decoder.decode(data))?.[1] : undefined
    if (kind === Kind.FILE || kind === Kind.OLD_FILE) found.push([placeOf(name.replace(/^\.?\//, "")), data])
  }
  return found
}
