import { Cursor, fail } from "../worker/wasm-code.ts"

const MORE = 0x80

/** For a file that no engine has checked yet. The other cursor would read on behind the end of it, some of the time for ever. */
export class CarefulCursor extends Cursor {
  override byte(): number {
    this.look(this.at)
    return super.byte()
  }
  override u32(): number {
    this.lookAtNumber()
    return super.u32()
  }
  override i32(): number {
    this.lookAtNumber()
    return super.i32()
  }
  override skip(): void {
    this.lookAtNumber()
    super.skip()
  }
  private lookAtNumber(): void {
    let last = this.at
    while (this.bytes[last]! >= MORE) last++
    this.look(last)
  }
  private look(at: number): void {
    if (at >= this.bytes.length) fail("the file ends too early")
  }
}
