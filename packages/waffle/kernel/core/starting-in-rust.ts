/** A start keeps its argument blocks through lock contention. Only a successful start transfers them to the program. */
import { Start } from "../core-ts/combined/kernel/apps.ts"
import { BLOCK_BYTES, Errno, NONE, P, ProcState } from "../core-ts/combined/kernel/layout.ts"
import { type PageChange, retryIfHeld } from "./page.ts"
import { KernelError } from "../page/own/kernel-error.ts"
import type { HostCalls } from "./host-calls.ts"
import { Answer } from "./shared-numbers.ts"

const HEADER = Start.WORDS * Int32Array.BYTES_PER_ELEMENT

/** A page that already holds the lock must give it back before Rust can start its own change. */
export function required<T>(
  page: PageChange,
  what: string,
  call: (rust: HostCalls) => T | undefined,
): T {
  retryIfHeld(page, what)
  const rust = page.kernel.core
  if (!rust) throw new KernelError(Errno.NOMEM, `no instance to ${what}`)
  const result = call(rust)
  if (result === undefined || result === Answer.NOT_HERE)
    throw new KernelError(Errno.IO, `Rust could not ${what}`)
  return result
}

export class StartingInRust {
  private block = NONE
  private readonly bytes: number

  constructor(
    private readonly page: PageChange,
    private readonly slot: number,
    private readonly request: Uint8Array,
    private readonly isFirst: boolean,
  ) {
    this.bytes = request.length - HEADER
  }
  begin(): number {
    const { bytes, slot, request, isFirst, page } = this
    const { kernel } = page
    if (bytes <= 0) return -Errno.INVAL
    if (bytes > kernel.at.blocks * BLOCK_BYTES) return -Errno.NOMEM
    if (!this.reserve()) return -Errno.AGAIN
    const head = new Int32Array(request.slice(0, HEADER).buffer)
    const fd = Start.Descriptors
    const pid = required(page, "start program", (rust) =>
      rust.startFor(slot, this.block, bytes, {
        uid: head[Start.Uid]!,
        gid: head[Start.Gid]!,
        terminal: head[Start.Terminal]!,
        gateway: head[Start.Gateway]!,
        descriptors: [head[fd]!, head[fd + 1]!, head[fd + 2]!],
        isFirst,
      }),
    )
    if (pid < 0) return pid
    this.block = NONE
    if (kernel.proc(kernel.find(pid), P.State) === ProcState.Ready) kernel.demandWorker()
    return pid
  }
  private reserve(): boolean {
    if (this.isHalfDone) return true
    const { slot, bytes, page } = this
    this.block = required(page, "reserve program arguments", (rust) => rust.reserve(slot, bytes))
    if (!this.isHalfDone) return false
    page.kernel.data(this.block, bytes).set(this.request.subarray(HEADER))
    return true
  }
  get isHalfDone(): boolean {
    return this.block !== NONE
  }
  /** The program never got these blocks. A stop frees them with the page's process. */
  giveUp(): void {
    if (!this.isHalfDone) return
    required(this.page, "release program arguments", (rust) =>
      rust.releaseBlocks(this.block, this.bytes),
    )
    this.block = NONE
  }
}
