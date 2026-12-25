/** Bytes that the page moves with several calls, because its room for one holds no more than `BYTES_AT_ONCE`. */
import { unlessTaken } from "../core-ts/files/src/shared/lock.ts"
import { BYTES_AT_ONCE } from "./page.ts"

/**
 * Moves so many bytes, as long as each call moves all that it was asked for. What the first ones have moved counts, whatever the
 * next one says.
 */
export function inPieces(
  bytes: number,
  move: (at: number, asked: number) => number | undefined,
): number | undefined {
  const first = Math.min(bytes, BYTES_AT_ONCE)
  let done = move(0, first)
  if (done !== first) return done
  while (done < bytes) {
    const [at, asked] = [done, Math.min(bytes - done, BYTES_AT_ONCE)]
    const count = unlessTaken(() => move(at, asked))?.answer ?? 0
    done += Math.max(0, count)
    if (count !== asked) break
  }
  return done
}
/** `pieces` have so many bytes in all. */
export function joined(
  pieces: readonly Uint8Array<ArrayBuffer>[],
  bytes: number,
): Uint8Array<ArrayBuffer> {
  if (pieces.length === 1) return pieces[0]!
  const all = new Uint8Array(bytes)
  let at = 0
  for (const piece of pieces) {
    all.set(piece, at)
    at += piece.length
  }
  return all
}
