// One running program: its instance, its memory and its row in the process table.
export interface ForkExports {
  readonly __wafflify_state: () => number
  readonly __wafflify_arena: () => number
  readonly __wafflify_rewind: (arena: number) => void
  readonly __wafflify_copies: WebAssembly.Table
}
export interface GuestExports extends Partial<ForkExports> {
  readonly memory: WebAssembly.Memory
  readonly _start: () => void
  readonly __waffle_signal_dispatch?: (signal: number) => void
}
const EMPTY = new ArrayBuffer(0)

export class Image {
  memory!: WebAssembly.Memory
  exports!: GuestExports
  bytes = new Uint8Array(EMPTY)
  view = new DataView(EMPTY)
  args: readonly Uint8Array[] = []
  env: readonly Uint8Array[] = []
  /** What `fork_resume` answers next. */
  forkResult = 0
  /** The replay code is in place. */
  linked = false
  /** The arena to rewind from, or 0 for an ordinary start. */
  arena = 0

  constructor(
    public slot: number,
    readonly module: number,
  ) {}

  attach(instance: WebAssembly.Instance): void {
    this.exports = instance.exports as unknown as GuestExports
    this.memory = this.exports.memory
    this.refresh()
  }

  /** Growth detaches the old buffer, which leaves the old view empty. */
  refresh(): void {
    if (this.bytes.byteLength > 0) return
    this.bytes = new Uint8Array(this.memory.buffer)
    this.view = new DataView(this.memory.buffer)
  }
}
