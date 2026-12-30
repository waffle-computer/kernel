/** Trusted imports of the Rust mapping API. Row numbers are one-based, owners are zero-based.
 * A call makes one attempt. A caller that holds Busy must release it before sleeping. */
import type { RustCore } from "../core/core.ts"

export enum Work {
  Prepare = 1,
  Exchange,
  Sync,
  Sweep,
  Wait,
}
export enum Turn {
  In = 1,
  Out,
  /** Out, a sample of the turn, and in again, with nobody in between. Its two answers are `turns`. */
  Renew,
  Start,
  Torn,
}
export enum Busy {
  Take = 1,
  Release,
  Check,
}
export enum PartState {
  None,
  Asked,
  Ready,
  Full,
  Leaving,
  Refused,
}
export enum BufferAction {
  Share = 1,
  Ready,
  Refuse,
  Drop,
  Free,
}
export enum Pages {
  Load = 1,
  Save,
  Reserve,
}
export const MapFlag = { Filled: 1, Write: 2, MayWrite: 4, Last: 8, Changing: 16 } as const

interface Arguments {
  mapping_turn: [caller: number, action: Turn, value: number]
  mapping_find: [caller: number, address: number, bytes: number]
  mapping_next: [caller: number, after: number]
  mapping_copy: [caller: number, after: number]
  mapping_split: [caller: number, to: number]
  mapping_fill: [caller: number, map: number]
  mapping_exchange: [caller: number, map: number, seen: bigint, brought: number, advance: boolean]
  mapping_busy: [caller: number, part: number, action: Busy]
  mapping_part: [caller: number, part: number]
  mapping_buffer: [caller: number, part: number, action: BufferAction, owner: number]
  mapping_pages: [
    caller: number,
    part: number,
    action: Pages,
    first: number,
    count: number,
    stamp: bigint,
  ]
  mapping_retire: [caller: number, part: number, lost: boolean]
  mapping_visit: [caller: number, fd: number, offset: bigint, bytes: number, write: boolean]
}

/** These are unsigned 64-bit slots at the start of a Worker's stage. */
enum TurnSlot {
  Entered,
  Since,
}
enum PartSlot {
  File,
  From,
  Pieces,
  Filled,
  Brings,
  Saved,
  Low,
  High,
  Disk,
  Inode,
  Stored,
}
enum MapSlot {
  Part,
  Address,
  Twin,
  Bytes,
  Flags,
  Seen,
  Brought,
  Brings,
}

export class MappingCalls {
  private readonly calls: { [Name in keyof Arguments]: (...args: Arguments[Name]) => number }
  private readonly slots: BigUint64Array
  readonly stage: Uint8Array

  constructor(private readonly core: Pick<RustCore, "kernel" | "stage" | "whole">) {
    this.calls = core.kernel as unknown as MappingCalls["calls"]
    this.stage = core.stage
    this.slots = new BigUint64Array(this.stage.buffer, this.stage.byteOffset, PartSlot.Stored + 1)
  }

  call<Name extends keyof Arguments>(name: Name, ...args: Arguments[Name]): number {
    return this.core.whole(() => this.calls[name](...args))
  }

  /** Take a result immediately. The next kernel call can reuse the same stage. */
  first(): bigint {
    return this.slots[0]!
  }

  /** Only after `Turn.Renew`: the turn that the thread is in now, and the one that it was told before it went in. */
  turns() {
    const s = this.slots
    return { entered: Number(s[TurnSlot.Entered]), since: Number(s[TurnSlot.Since]) }
  }

  /** Only after a positive mapping_part result. Never keep a view across a wait. */
  part() {
    const s = this.slots
    return {
      file: Number(s[PartSlot.File]),
      from: Number(s[PartSlot.From]),
      pieces: Number(s[PartSlot.Pieces]),
      filled: Number(s[PartSlot.Filled]),
      brings: s[PartSlot.Brings]!,
      saved: s[PartSlot.Saved]!,
      low: Number(s[PartSlot.Low]),
      high: Number(s[PartSlot.High]),
      disk: Number(s[PartSlot.Disk]),
      inode: Number(s[PartSlot.Inode]),
      stored: s[PartSlot.Stored] !== 0n,
    }
  }

  /** Only after a positive mapping_find, mapping_next or mapping_copy result. */
  map() {
    const s = this.slots
    return {
      part: Number(s[MapSlot.Part]),
      copy: Number(s[MapSlot.Address]),
      twin: Number(s[MapSlot.Twin]),
      bytes: Number(s[MapSlot.Bytes]),
      flags: Number(s[MapSlot.Flags]),
      seen: s[MapSlot.Seen]!,
      brought: Number(s[MapSlot.Brought]),
      brings: s[MapSlot.Brings]!,
    }
  }
}
