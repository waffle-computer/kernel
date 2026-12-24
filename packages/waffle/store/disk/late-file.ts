/**
 * The file of a volume that nobody has used yet, before it is open. What is written goes into the real file as soon as
 * there is one, and until then nothing is said to be saved.
 */
import type { DiskFile } from "./disk-file.ts"
import type { OpenFile } from "./disk-loop.ts"
import { readRoot } from "./root.ts"
import type { SpareRoom } from "./spare-room.ts"

/** A volume was there already. */
export class NotNew extends Error {}

export class LateFile implements OpenFile {
  private real: OpenFile | undefined
  private size = 0
  private readonly writes: { readonly at: number; readonly bytes: Uint8Array }[] = []

  attach(real: OpenFile): void {
    if (readRoot(real)) throw new NotNew("this volume is not new")
    real.truncate(this.size)
    for (const { at, bytes } of this.writes.splice(0)) {
      if (real.write(bytes, { at }) !== bytes.length) throw new Error("the disk took only a part")
    }
    this.real = real
  }
  private get open(): DiskFile {
    if (!this.real) throw new Error("this volume is not open yet")
    return this.real
  }
  get isLost(): boolean {
    return this.real?.isLost ?? false
  }
  read(into: Uint8Array, options: { at: number }): number {
    // Nothing was ever in it.
    return !this.real && this.writes.length === 0 ? 0 : this.open.read(into, options)
  }
  write(from: Uint8Array, options: { at: number }): number {
    if (this.real) return this.real.write(from, options)
    this.writes.push({ at: options.at, bytes: from.slice() })
    this.size = Math.max(this.size, options.at + from.length)
    return from.length
  }
  flush(): void {
    this.open.flush()
  }
  getSize(): number {
    return this.real?.getSize() ?? this.size
  }
  truncate(size: number): void {
    if (this.real) this.real.truncate(size)
    else this.size = size
  }
  close(): void {
    this.open.close()
  }
  isCurrent(): Promise<boolean> {
    return this.real!.isCurrent()
  }
  reopen(): Promise<boolean> {
    return this.real!.reopen()
  }
  get spare(): SpareRoom | undefined {
    return this.real?.spare
  }
  async bytesLeft(): Promise<number | undefined> {
    return this.real!.bytesLeft?.()
  }
}
