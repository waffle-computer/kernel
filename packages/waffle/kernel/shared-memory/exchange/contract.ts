/** A program Worker loads this only when a guest shares mapped files. */
export const EXCHANGE_FILE = "exchange.wasm"

// Mappings are whole 64 KiB pages. All pointers, sizes and piece indices are unsigned.
// The Worker uses >>> 0 on i32 addresses before indexing a view, including above 2 GiB.
export const StoreNotes = {
  header: 16,
  low: -16,
  high: -12,
  bytes: 1 << 20,
  rooms: 33,
  room: 32 << 10,
  piece: 1 << 14,
  batch: 1024,
  // Within a room. No exchange uses what is between spare and staged.
  fileNotes: 4096,
  spare: 12288,
  staged: 16384,
} as const

/** Instead of the address of a twin or of notes. */
export const ABSENT = 0

/**
 * What `exchange.ts` needs of this file, as an argument. It comes later than the rest of a Worker, and a module that does may not import
 * values which the Worker has from the start: one script for all would then wrap those in functions.
 */
export const EXCHANGE_VALUES = { file: EXCHANGE_FILE, layout: StoreNotes, absent: ABSENT } as const
export type ExchangeValues = typeof EXCHANGE_VALUES

/** Recipe address + header = store_notes. Room i starts at store_notes + bytes + i * room.
 * A thread that finds them all taken has its room elsewhere in the program's memory.
 * Bounds are inclusive. A zero high means no mappings. Set note_turn to the thread's
 * current turn at each entry and also whenever a call returns to the program, because
 * the turn can move during the call. A store noted with an older turn can be missed.
 * Before the kernel itself writes into the guest, mark every destination piece with
 * that turn, including the last piece of a crossing write. Skip empty ranges. */
export interface NotedProgram {
  readonly store_notes: WebAssembly.Global<"i32">
  readonly note_turn: WebAssembly.Global<"i32">
}

/** runtime_proc import. Use the 0xfe subopcode, effective address and original operands
 * (i32 zero-extended, absent operands zero). The host checks the actual mapping under
 * its lock, including holes between bounds. Fence has opcode 3 and three zero inputs.
 * For __waffle_atomic, exchange all parts before and after, including for a barrier.
 * Under Busy exchange its part again, then perform the file atomic and merge its
 * 16-byte vector. Mark before a possible write, even a failed compare-exchange.
 * The original atomic.fence still runs. A store or fence returns 0n. Errors trap. */
export interface AtomicImport {
  __waffle_atomic(op: number, at: number, first: bigint, second: bigint): bigint
}

/** Imports of the separate exchange module. Bind one part under Busy, without yielding.
 * read can also reach the u64 file notes following the part. Only write touches file data.
 * Keep this instance and all four capabilities private to the Worker. */
export interface ExchangeImports {
  readonly env: { readonly memory: WebAssembly.Memory }
  readonly home: {
    read(fileOffset: number, to: number, bytes: number): void
    /** Increment Brings atomically, once before the first mark. */
    raise(): void
    /** Set this piece's file note to Brings before write. */
    mark(piece: number): void
    write(fileOffset: number, from: number, bytes: number): void
  }
}

/** All ranges are checked by the host against kernel rows before calling. Twin zero
 * is read-only. Notes zero on a writable mapping selects everything. The room must be
 * exclusive to this thread. The memory can contain anything, including a forged list. */
export interface Exchange {
  /** Before a kernel write, after re-entry. Empty ranges and absent notes do nothing.
   * The Worker verifies the destination against the current guest memory first. */
  note(notes: number, address: number, bytes: number, turn: number): void
  /** A note counts from brought up to newest, both included and going round zero. newest
   * is one turn after the thread's own, because a sibling can be there and can overwrite
   * a note before it stores. Anything beyond is an old note, whose store is out already.
   * For the pre-lock check, pass news = 0 and use only the count. With news = 1
   * the batch's file notes must already be at room + fileNotes. Pass at most batch
   * pieces, in groups of four. The list in room is untrusted after this call. */
  pick(
    copy: number,
    twin: number,
    notes: number,
    room: number,
    pieces: number,
    brought: number,
    newest: number,
    seen: bigint,
    news: 0 | 1,
  ): number
  /** Complete part. Set news when Brings differs from Seen. Decide alone after locking.
   * Use around calls, barriers and mapped atomics, at turn checks, and before signal
   * delivery. On return commit Seen. Only the sample before a call moves Brought,
   * one turn behind it for threaded programs. Returns whether Brings rose. */
  exchange(
    copy: number,
    twin: number,
    notes: number,
    room: number,
    pieces: number,
    brought: number,
    newest: number,
    seen: bigint,
    news: 0 | 1,
    alone: 0 | 1,
  ): 0 | 1
  /** Merge a staged 16-byte vector after a file atomic, or a whole aligned stretch of
   * 16..16384 bytes. Returns whether to publish the staged bytes. No host calls.
   * With twin zero it returns 0 at once and neither reads nor writes memory: the exchange
   * before the atomic already brought the copy up to date under the same Busy.
   * A new aligned u16, u32 or u64 appears in one piece, unless another thread of the
   * program stores into the same number meanwhile. */
  merge(copy: number, twin: number, staged: number, bytes: number, alone: 0 | 1): 0 | 1
}
