/** A program's end of a connection to the graphics card: two rings of records and the memory for what the card sends back. */
import {
  GPU_COMMAND_HEADER_BYTES,
  GPU_COMPLETION_HEADER_BYTES,
} from "../../browser/display/generated/graphics-layout.ts"
import { settleGraphicsOpen } from "../../browser/display/open.ts"
import {
  GPU_ERRNO,
  GPU_TERMINAL,
  OpenControl,
  OpenStatus,
  ReaderControl,
  ReaderLock,
} from "../../browser/display/protocol.ts"
import { PayloadDirectory, terminalErrno } from "../../browser/gpu/payload.ts"
import type { Handle } from "../../browser/gpu/protocol.ts"
import { RecordRing, RingResultKind } from "../../browser/gpu/ring.ts"
import { ENOBUFS } from "../../core/control/errno.ts"
import type { WorkerKernel as Kernel } from "../worker/task/binding.ts"
import type { Link } from "./messages.ts"
import { Sleepers } from "./sleepers.ts"

export class Connection {
  readonly commands: RecordRing
  readonly replies: RecordRing
  /** Processes that wait until it is open, for room in the commands, and for replies. */
  readonly opening: Sleepers
  readonly writers: Sleepers
  readonly readers: Sleepers
  /** Those that wait until another thread has read. */
  readonly turns: Sleepers
  private readonly control: Int32Array
  private readonly reader: Int32Array
  private readonly payload: PayloadDirectory

  constructor(
    kernel: Kernel,
    private readonly link: Link,
  ) {
    this.control = new Int32Array(link.control)
    this.reader = new Int32Array(link.reader)
    this.commands = new RecordRing(link.commands, GPU_COMMAND_HEADER_BYTES)
    this.replies = new RecordRing(link.replies, GPU_COMPLETION_HEADER_BYTES)
    this.payload = new PayloadDirectory(link.arena)
    this.opening = new Sleepers(kernel, (seen) =>
      Atomics.waitAsync(this.control, OpenControl.status, seen),
    )
    this.writers = new Sleepers(kernel, (seen) => this.commands.waitAsync(seen))
    this.readers = new Sleepers(kernel, (seen) => this.replies.waitAsync(seen))
    this.turns = new Sleepers(kernel, (seen) =>
      Atomics.waitAsync(this.reader, ReaderControl.lock, seen),
    )
  }

  get id(): number {
    return this.link.id
  }
  /** `OpenStatus.pending`, `OpenStatus.open`, or a negative errno. */
  get status(): number {
    return Atomics.load(this.control, OpenControl.status)
  }
  get isPending(): boolean {
    return this.status === OpenStatus.pending
  }
  /** Why it takes no more commands, as a negative errno, or 0. */
  get failure(): number {
    const terminal = this.commands.terminal()
    return terminal ? terminalErrno(terminal.reason) : 0
  }
  end(reason: number): void {
    settleGraphicsOpen(this.link, GPU_ERRNO.terminal, reason)
  }

  /** One thread at a time reads replies, from its first look to its last. */
  tryRead(): boolean {
    const { lock } = ReaderControl
    return (
      Atomics.compareExchange(this.reader, lock, ReaderLock.free, ReaderLock.held) ===
      ReaderLock.free
    )
  }
  endRead(): void {
    Atomics.store(this.reader, ReaderControl.lock, ReaderLock.free)
    Atomics.notify(this.reader, ReaderControl.lock)
  }
  /**
   * How many bytes of whole replies it has put into `into`, 0 when there are none yet, or a negative errno. The service ends the
   * commands first, then says why in a last reply. So only the end of the replies counts here, after all of them were read.
   */
  drain(into: Uint8Array): number {
    let written = 0
    while (written < into.length) {
      const result = this.replies.readInto(into.subarray(written))
      if (result.kind === RingResultKind.record) {
        written += result.bytes
        continue
      }
      if (written > 0) return written
      if (result.kind === RingResultKind.short) return -ENOBUFS
      return result.kind === RingResultKind.terminal ? terminalErrno(result.reason) : 0
    }
    return written || -ENOBUFS
  }
  /** Copies what the card has mapped for the program. Once: its room is free after that. */
  copy(handle: Handle, into: Uint8Array): number {
    return this.payload.copyOnce(
      handle,
      into,
      () => this.commands.terminal()?.reason,
      (reason) => {
        this.end(reason)
        return this.commands.terminal()?.reason ?? GPU_TERMINAL.service
      },
    )
  }
}
