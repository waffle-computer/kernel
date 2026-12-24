/** Short texts that stand for contents of any size. Two that differ have different ones. */
import { hexOf } from "../../../late/source.ts"

const HASH = "SHA-256"
/** The browser hashes only what is in one piece. Two callers who bring the same bytes cut them in the same places. */
const PIECE = 256 * 1024
const encoder = new TextEncoder()

const hashOf = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
  hexOf(new Int32Array(await crypto.subtle.digest(HASH, bytes)))

export const digestOfText = (text: string): Promise<string> => hashOf(encoder.encode(text))
/** `piece` brings so many bytes from there on. */
export async function digestOf(
  size: number,
  piece: (at: number, length: number) => Promise<Uint8Array<ArrayBuffer>>,
): Promise<string> {
  const all = [String(size)]
  for (let at = 0; at < size; at += PIECE)
    all.push(await hashOf(await piece(at, Math.min(PIECE, size - at))))
  return digestOfText(all.join())
}
