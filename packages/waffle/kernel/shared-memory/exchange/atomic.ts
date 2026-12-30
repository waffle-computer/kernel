import type { FileAtomic } from "./exchange.ts"

// The seven address widths repeat for each family of Wasm threads instructions.
// The two i32 subword forms are followed by the three i64 subword forms.
const WIDTHS = [4, 8, 1, 2, 1, 2, 4] as const
const FIRST_LOAD = 0x10
export const ATOMIC_FENCE = 3
enum Operation {
  Load,
  Store,
  Add,
  Sub,
  And,
  Or,
  Xor,
  Exchange,
  CompareExchange,
}

type Word = Uint8Array | Uint16Array | Uint32Array

/** Convert before crossing into Number so an i64 operand retains all its low bits. */
const low = (operand: bigint): number => Number(BigInt.asUintN(32, operand))

function narrow(op: Operation, words: Word, first: number, second: number): number {
  switch (op) {
    case Operation.Load:
      return Atomics.load(words, 0)
    case Operation.Store:
      Atomics.store(words, 0, first)
      return 0
    case Operation.Add:
      return Atomics.add(words, 0, first)
    case Operation.Sub:
      return Atomics.sub(words, 0, first)
    case Operation.And:
      return Atomics.and(words, 0, first)
    case Operation.Or:
      return Atomics.or(words, 0, first)
    case Operation.Xor:
      return Atomics.xor(words, 0, first)
    case Operation.Exchange:
      return Atomics.exchange(words, 0, first)
    case Operation.CompareExchange:
      return Atomics.compareExchange(words, 0, first, second)
  }
}

function wide(op: Operation, words: BigUint64Array, first: bigint, second: bigint): bigint {
  switch (op) {
    case Operation.Load:
      return Atomics.load(words, 0)
    case Operation.Store:
      Atomics.store(words, 0, first)
      return 0n
    case Operation.Add:
      return Atomics.add(words, 0, first)
    case Operation.Sub:
      return Atomics.sub(words, 0, first)
    case Operation.And:
      return Atomics.and(words, 0, first)
    case Operation.Or:
      return Atomics.or(words, 0, first)
    case Operation.Xor:
      return Atomics.xor(words, 0, first)
    case Operation.Exchange:
      return Atomics.exchange(words, 0, first)
    case Operation.CompareExchange:
      return Atomics.compareExchange(words, 0, first, second)
  }
}

function wordAt(width: number, buffer: SharedArrayBuffer, offset: number): Word {
  if (width === 4) return new Uint32Array(buffer, offset, 1)
  if (width === 2) return new Uint16Array(buffer, offset, 1)
  return new Uint8Array(buffer, offset, 1)
}

/** The same instruction works in a private hole or at an offset in a held part.
 * The fence and wait instructions have their own paths. */
export function atomicInstruction(opcode: number, address: number, first: bigint, second: bigint) {
  const index = opcode - FIRST_LOAD
  const op = Math.floor(index / WIDTHS.length)
  if (!Number.isInteger(opcode) || op < Operation.Load || op > Operation.CompareExchange)
    throw new WebAssembly.RuntimeError("Unknown atomic instruction")
  const width = WIDTHS[index % WIDTHS.length]!
  const at = address >>> 0
  if (at % width !== 0) throw new WebAssembly.RuntimeError("Unaligned atomic access")
  const canStore = op !== Operation.Load

  function apply(buffer: SharedArrayBuffer, offset: number): bigint {
    if (width === 8) return wide(op, new BigUint64Array(buffer, offset, 1), first, second)
    return BigInt(narrow(op, wordAt(width, buffer, offset), low(first), low(second)))
  }

  function onFile(buffer: SharedArrayBuffer): FileAtomic {
    return { address: at, width, canStore, apply: (offset) => apply(buffer, offset) }
  }
  return { address: at, width, canStore, apply, onFile }
}
