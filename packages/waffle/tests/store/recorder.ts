import { PAGE } from "../../kernel/tables/store.ts"
import { MemoryFile } from "./memory-file.ts"

/** One write as the disk has it, or not. */
export interface Write {
  readonly at: number
  readonly bytes: Uint8Array
}
/** Keeps what every flush brought, so that a test can choose which of them arrived. */
export class Recorder extends MemoryFile {
  /** The writes of each flush, and at the end those that no flush has covered. */
  readonly steps: Write[][] = [[]]
  /** Fewer, because each one stays in memory. */
  protected override readonly flushesMost = 5000
  constructor(readonly start = new MemoryFile()) {
    super(start)
  }
  override write(from: Uint8Array, options: { at: number }): number {
    this.steps.at(-1)!.push({ at: options.at, bytes: from.slice() })
    return super.write(from, options)
  }
  override flush(): void {
    this.steps.push([])
    super.flush()
  }
  /** The disk after a power cut, with the writes that `arrives` says. The file's length is always there. */
  after(arrives: (step: number, write: Write) => boolean): MemoryFile {
    const file = new MemoryFile(this.start)
    file.truncate(this.getSize())
    for (const [step, writes] of this.steps.entries()) {
      for (const write of writes)
        if (arrives(step, write) && write.at < file.getSize()) file.write(write.bytes, write)
    }
    file.flush()
    return file
  }
}
export const isRoot = ({ at }: Write): boolean => at < 2 * PAGE
export const isLog = ({ bytes }: Write): boolean =>
  new Int32Array(bytes.buffer, 0, 2)[1] === 0x4b4e_4843
export const isContents = (write: Write): boolean => !isRoot(write) && !isLog(write)
