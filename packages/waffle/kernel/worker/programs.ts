/** Programs that were prepared ahead of time, as the kernel has to know them before they are fetched. Everything else travels in their files. */
import type { ImageData } from "../late/system-image.ts"

export interface PackedProgram {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
  /** The size of the file that is served, which is also what `stat` answers. */
  readonly size: number
  /** The SHA-256 of that file. */
  readonly source: string
}

const wordsOf = (hash: string): Int32Array => new Int32Array(Uint8Array.fromHex(hash).buffer)
/** The programs as an image without their bytes. */
export function imageOf(programs: readonly PackedProgram[]): ImageData {
  const entries = programs.map(({ id, path, aliases, size, source }) => ({
    name: id,
    source: wordsOf(source),
    paths: [path].concat(aliases, id === "dash" ? "/bin/sh" : []),
    at: 0,
    size,
    isPrepared: true,
  }))
  return { bytes: new SharedArrayBuffer(0), entries }
}
