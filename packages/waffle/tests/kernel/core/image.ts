/** A small system image, for tests of files whose contents are in it. */
import type { Programs, RustCore } from "../../../kernel/core/core.ts"
import { Making, partsOf } from "../../../kernel/core/making.ts"
import { makePart } from "../../../kernel/core/making-in-rust.ts"
import { newStat } from "../../../kernel/tables/files.ts"
import type { World } from "../world.ts"

/** No two pages of a program are alike. */
export const programOf = (size: number, seed: number): Uint8Array =>
  Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 12) * 7 + seed) & 0xff)
/** What stands for the contents of the program with this number. */
export const standsFor = (number: number): Int32Array => newStat().source.fill(100 + number)

/** The programs that every Worker has. */
export class Image implements Programs {
  /** How often somebody wanted bytes of them. */
  shown = 0
  /** Another Worker does this once, while the next bytes are copied. */
  meanwhile: (() => void) | undefined
  constructor(readonly programs: readonly Uint8Array[]) {}
  find(source: Int32Array): number {
    return this.programs.findIndex((_, i) => standsFor(i).every((word, at) => word === source[at]))
  }
  sizeOf(program: number): number {
    return this.programs[program]!.length
  }
  bytesOf(program: number): Uint8Array {
    this.shown++
    const act = this.meanwhile
    this.meanwhile = undefined
    act?.()
    return this.programs[program]!
  }
  sourceOf(program: number): Int32Array {
    return standsFor(program)
  }
  /** The file at `path` is this program from now on. */
  install({ kernel }: World, path: string, program: number): void {
    const size = this.programs[program]!.length
    const source = this.sourceOf(program)
    const [part] = partsOf([
      { kind: Making.LATER, path, mode: 0o755, size, source, isOfImage: true },
    ])
    const { answer } = makePart(kernel.core as RustCore, part!)
    if (answer !== 0) throw new Error(`no program: ${answer}`)
  }
  /** The Worker reads its programs here. */
  giveTo({ kernel }: World): void {
    ;(kernel.core as RustCore | undefined)?.readFrom(this)
  }
}
