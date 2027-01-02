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

/** The call all nine Atomics methods accept. Load uses neither operand, and only
 * compare-exchange uses the second. A view decides between numbers and bigints. */
interface Action {
  (words: Word, index: number, first: number, second: number): number
  (words: BigUint64Array, index: number, first: bigint, second: bigint): bigint
}

const ACTIONS: Readonly<Record<Operation, Action>> = {
  [Operation.Load]: Atomics.load,
  [Operation.Store]: Atomics.store,
  [Operation.Add]: Atomics.add,
  [Operation.Sub]: Atomics.sub,
  [Operation.And]: Atomics.and,
  [Operation.Or]: Atomics.or,
  [Operation.Xor]: Atomics.xor,
  [Operation.Exchange]: Atomics.exchange,
  [Operation.CompareExchange]: Atomics.compareExchange,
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
  const op: Operation = Math.floor(index / WIDTHS.length)
  if (!Number.isInteger(opcode) || op < Operation.Load || op > Operation.CompareExchange)
    throw new WebAssembly.RuntimeError("Unknown atomic instruction")
  const width = WIDTHS[index % WIDTHS.length]!
  const at = address >>> 0
  if (at % width !== 0) throw new WebAssembly.RuntimeError("Unaligned atomic access")
  const canStore = op !== Operation.Load
  const action = ACTIONS[op]

  function apply(buffer: SharedArrayBuffer, offset: number): bigint {
    const value =
      width === 8
        ? action(new BigUint64Array(buffer, offset, 1), 0, first, second)
        : BigInt(action(wordAt(width, buffer, offset), 0, low(first), low(second)))
    // Atomics.store answers with its operand, the Wasm instruction with nothing.
    return op === Operation.Store ? 0n : value
  }

  function onFile(buffer: SharedArrayBuffer): FileAtomic {
    return { address: at, width, canStore, apply: (offset) => apply(buffer, offset) }
  }
  return { address: at, width, canStore, apply, onFile }
}
