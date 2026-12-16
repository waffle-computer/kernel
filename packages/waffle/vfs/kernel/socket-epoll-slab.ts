/** Maximum simultaneously epoll-watched socket endpoints in the lazy 96 KiB slab. */
export const SOCKET_EPOLL_SLAB_SLOTS = 4_096
/** Six 32-bit words per slot: `[seqlockGen, mask, inSeq, outSeq, errHupSeq, _pad]`. */
const SOCKET_EPOLL_SLOT_WORDS = 6
const SOCKET_EPOLL_SLOT_BYTES = SOCKET_EPOLL_SLOT_WORDS * Int32Array.BYTES_PER_ELEMENT
/** Fixed 96 KiB SharedArrayBuffer (`4,096 * 24 B`), mapped ONLY in `waffle-net` and `waffle-fs`. */
export const SOCKET_EPOLL_SLAB_BYTES = SOCKET_EPOLL_SLAB_SLOTS * SOCKET_EPOLL_SLOT_BYTES

const SocketEpollSlotWord = Object.freeze({
  SEQ: 0,
  MASK: 1,
  IN_SEQ: 2,
  OUT_SEQ: 3,
  ERR_HUP_SEQ: 4,
  PAD: 5,
} as const)

/** Bitmask of keyed epoch counters to bump when a socket endpoint updates its slab slot. */
export const SocketEpollBump = Object.freeze({
  NONE: 0,
  IN: 1,
  OUT: 2,
  ERR_HUP: 4,
  ALL: 7,
} as const)

export interface SocketEpollSnapshot {
  readonly mask: number
  readonly inSeq: number
  readonly outSeq: number
  readonly errHupSeq: number
}

export interface SocketEpollWakeEntry {
  readonly slotIndex: number
  readonly mask: number
}

export interface SocketEpollWatchResult {
  readonly slab?: SharedArrayBuffer
}

/** Sole-writer (`waffle-net`) lock-free seqlock publish into slot `slotIndex`. */
export function writeSocketEpollSlot(
  words: Int32Array,
  slotIndex: number,
  mask: number,
  inSeq: number,
  outSeq: number,
  errHupSeq: number,
): void {
  const base = slotIndex * SOCKET_EPOLL_SLOT_WORDS
  const gen = Atomics.load(words, base + SocketEpollSlotWord.SEQ)
  Atomics.store(words, base + SocketEpollSlotWord.SEQ, (gen + 1) | 0)
  Atomics.store(words, base + SocketEpollSlotWord.MASK, mask | 0)
  Atomics.store(words, base + SocketEpollSlotWord.IN_SEQ, inSeq | 0)
  Atomics.store(words, base + SocketEpollSlotWord.OUT_SEQ, outSeq | 0)
  Atomics.store(words, base + SocketEpollSlotWord.ERR_HUP_SEQ, errHupSeq | 0)
  Atomics.store(words, base + SocketEpollSlotWord.SEQ, (gen + 2) | 0)
}

/** Sole-reader (`waffle-fs`) lock-free seqlock read of slot `slotIndex`. */
export function readSocketEpollSlot(words: Int32Array, slotIndex: number): SocketEpollSnapshot {
  const base = slotIndex * SOCKET_EPOLL_SLOT_WORDS
  for (;;) {
    const before = Atomics.load(words, base + SocketEpollSlotWord.SEQ)
    if ((before & 1) !== 0) continue
    const mask = Atomics.load(words, base + SocketEpollSlotWord.MASK) >>> 0
    const inSeq = Atomics.load(words, base + SocketEpollSlotWord.IN_SEQ) | 0
    const outSeq = Atomics.load(words, base + SocketEpollSlotWord.OUT_SEQ) | 0
    const errHupSeq = Atomics.load(words, base + SocketEpollSlotWord.ERR_HUP_SEQ) | 0
    if (Atomics.load(words, base + SocketEpollSlotWord.SEQ) !== before) continue
    return { mask, inSeq, outSeq, errHupSeq }
  }
}
