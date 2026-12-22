// One running program: its instance, its memory and its row in the process table.
import type { StringBlock } from "../../abi/calls.ts"
import { type ForkParts, Mode } from "./fork.ts"

export interface GuestExports {
  readonly memory: WebAssembly.Memory
  readonly _start: () => void
  readonly __waffle_signal_dispatch?: () => number
  readonly __wafflify_state?: () => number
  readonly __wafflify_arena?: () => number
  readonly __wafflify_rewind?: (arena: number) => void
  readonly __wafflify_get_i32?: (slot: number) => number
  readonly __wafflify_set_i32?: (value: number, slot: number) => void
  readonly __wafflify_copies?: WebAssembly.Table
}
export const WASM_PAGE = 65536
const RED_ZONE = 128
const NO_STRINGS: StringBlock = { bytes: new Uint8Array(0), count: 0 }

export class Image {
  bytes: Uint8Array
  args = NO_STRINGS
  env = NO_STRINGS
  /** What `fork_resume` answers next. */
  forkResult = 0
  /** The replay code is in place. */
  linked = false
  /** The arena to rewind from, or 0 for an ordinary start. */
  arena = 0

  constructor(
    /** NONE until its process exists. */
    public slot: number,
    readonly module: number,
    readonly exports: GuestExports,
  ) {
    this.bytes = new Uint8Array(exports.memory.buffer)
  }

  /** Growth detaches the old buffer, which leaves the old view empty. */
  refresh(): void {
    if (this.bytes.length === 0) this.bytes = new Uint8Array(this.exports.memory.buffer)
  }

  growTo(size: number): void {
    const missing = (size - this.exports.memory.buffer.byteLength) / WASM_PAGE
    if (missing > 0) this.exports.memory.grow(missing)
    this.refresh()
  }

  /**
   * Where live memory starts in a captured program. Its stack grows down from below all data, so
   * nothing under the stack pointer counts.
   */
  liveFrom(fork: ForkParts): number {
    return Math.max(0, (this.exports.__wafflify_get_i32!(fork.stackPointer) >>> 0) - RED_ZONE)
  }

  /** Continues from the captured stack in `arena`. Rewinding also restores the globals. */
  rewind(fork: ForkParts): void {
    const { exports, arena } = this
    this.arena = 0
    // An instance that ran before may rewind only if it says that it was captured.
    if (exports.__wafflify_get_i32!(fork.started) !== 0) exports.__wafflify_set_i32!(Mode.CAPTURED, fork.setMode)
    exports.__wafflify_rewind!(arena)
  }
}
