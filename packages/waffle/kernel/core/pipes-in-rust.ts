/** What the page does with its ends of pipes. `undefined` when TypeScript has to do that. */
import { BLOCK } from "../abi/calls.ts"
import type { PageCalls, PageCore } from "./page.ts"
import { inPieces } from "./pieces.ts"

/** Where the list of a `read` or `write` is, behind the count that it answers. It has one piece: where that begins, and its length. */
const LIST = 16
const LENGTH = LIST + 4
type Moves = PageCalls["wasi_snapshot_preview1"]["fd_read"]

export class PipesInRust {
  constructor(
    private readonly core: PageCore,
    /** The process that has the descriptors. */
    private readonly slot: number,
  ) {}

  /** What is in the pipe, at most so many bytes. Or 0 when nobody can write to it any more, `BLOCK`, or a negative errno. */
  read(fd: number, most: number): Uint8Array<ArrayBuffer> | number | undefined {
    const { bytes, data } = this.core
    const pieces: Uint8Array<ArrayBuffer>[] = []
    const count = inPieces(most, (_, asked) => {
      const count = this.move((calls) => calls.wasi_snapshot_preview1.fd_read, fd, asked)
      if (count !== undefined && count > 0) pieces.push(bytes.slice(data, data + count))
      return count
    })
    return count !== undefined && count > 0 ? joined(pieces, count) : count
  }
  /** How many of these bytes found room. Or `BLOCK`, or a negative errno. */
  write(fd: number, from: Uint8Array): number | undefined {
    const { bytes, data } = this.core
    return inPieces(from.length, (at, asked) => {
      // The page can have sent the buffer away. Then nothing is left of it, and `subarray` would throw.
      if (asked > 0) bytes.set(from.subarray(at, at + asked), data)
      return this.move((calls) => calls.wasi_snapshot_preview1.fd_write, fd, asked)
    })
  }
  private move(choose: (calls: PageCalls) => Moves, fd: number, asked: number): number | undefined {
    const { core, slot } = this
    const { answer, data, view } = core
    const errno = core.make(slot, (calls) => {
      view.setUint32(answer + LIST, data, true)
      view.setUint32(answer + LENGTH, asked, true)
      return choose(calls)(fd, answer + LIST, 1, answer)
    })
    if (errno === undefined || errno === BLOCK) return errno
    return errno === 0 ? view.getUint32(answer, true) : -errno
  }
}
function joined(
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
