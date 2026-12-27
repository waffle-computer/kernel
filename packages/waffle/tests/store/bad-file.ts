import { PAGE } from "../kernel/core.ts"
import { MemoryFile } from "./memory-file.ts"

/** The device cannot read one block of it. */
export class BadFile extends MemoryFile {
  bad = -1
  override read(into: Uint8Array, options: { at: number }): number {
    const from = this.bad * PAGE
    if (options.at < from + PAGE && options.at + into.length > from)
      throw new DOMException("the device fails", "UnknownError")
    return super.read(into, options)
  }
  /** A disk puts a block that is written anew somewhere else. For a part of it a system first has to read the rest. */
  override write(from: Uint8Array, options: { at: number }): number {
    const [bad, end] = [this.bad * PAGE, options.at + from.length]
    const isTouched = options.at < bad + PAGE && end > bad
    if (isTouched && (options.at > bad || end < bad + PAGE))
      throw new DOMException("the device fails", "UnknownError")
    if (isTouched) this.bad = -1
    return super.write(from, options)
  }
}
/** The same contents, with one block that cannot be read any more, or not just now. */
export function badAt(from: MemoryFile, block: number): BadFile {
  const file = new BadFile(from)
  file.bad = block
  return file
}
