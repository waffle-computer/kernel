/** The part of a connection to another computer that page code makes: how it begins, how bytes go over it, and how it ends. */
import type {
  NetConnect,
  NetOutboundStream,
  NetOutboundTarget,
} from "../../browser/net/outbound.ts"
import { untilAborted } from "../../core/control/until-aborted.ts"
import type { Connection } from "./outside.ts"

/**
 * So long a computer may take for each `STEP` bytes of a piece that a program has left behind. Nobody sees how much of a piece it
 * has taken, so a large one gets more time, or a slow line would be cut. While there is a program, it may take as long as it likes.
 *
 * When a computer has refused something, the connection is given up after as long a time in which nothing has moved: no bytes came
 * from there, and the program has made no room for the next piece. The kernel takes one of up to `PIPE_BUF` bytes only as a whole,
 * so less room doesn't count then.
 */
export const MOST_STALL_MS = 10_000
export const STEP = 16_384
/**
 * After a refusal the limit is so much longer. The page may notice a little room for a long piece only when it looks by itself. A
 * visible page does that every 250 ms, see `Lookout`. So a read at the last moment still counts.
 */
const LATE_MS = 300
const ignore = (): void => {}

/** What the page's `connect` answers. Rejects as soon as `signal` is aborted, and lets go of a connection that comes later. */
export async function opened(
  connect: NetConnect,
  target: NetOutboundTarget,
  signal: AbortSignal,
): Promise<NetOutboundStream> {
  signal.throwIfAborted()
  // It may also throw, or answer without a promise.
  const opening = (async () => connect(target, signal))()
  try {
    return await untilAborted(opening, signal)
  } catch (error) {
    void opening.then(letGo).catch(ignore)
    throw error
  }
}
export function letGo({ readable, writable }: NetOutboundStream): void {
  void readable.cancel().catch(ignore)
  void writable.abort().catch(ignore)
}
/**
 * Carries bytes in both directions until both are over, or the program has closed its socket. `first` is what it has sent
 * already. A computer that takes nothing more may have answered before, as a web server does that refuses an upload. So the program
 * gets that answer to its end, and the connection is over only then. Throws when the answer breaks off, and when `abort` is
 * aborted, which it does itself when nothing moves for too long, see `MOST_STALL_MS`. What the program hasn't got by then is lost.
 */
export async function relay(
  inner: Connection,
  { readable, writable }: NetOutboundStream,
  first: Promise<Uint8Array | undefined>,
  abort: AbortController,
  mostStall: number,
): Promise<void> {
  const [reader, writer] = [readable.getReader(), writable.getWriter()]
  let limit: ReturnType<typeof setTimeout> | undefined
  /** The other computer takes nothing more. Before that, an answer costs no timer. */
  let isRefused = false
  let isOver = false
  /** Gives the connection up after this time, unless it is over by then or somebody asks again. */
  const endAfter = (ms: number): void => {
    clearTimeout(limit)
    if (!isOver) limit = setTimeout(() => abort.abort(), ms)
  }
  /** False when the other computer takes nothing more. */
  const isTaken = async (work: Promise<void>, count = STEP): Promise<boolean> => {
    const most = mostStall * Math.ceil(count / STEP)
    const taking = work.then(
      () => true,
      () => false,
    )
    if (!(await inner.outlasts(taking))) endAfter(most)
    const answer = await taking
    clearTimeout(limit)
    return answer
  }
  const send = async (): Promise<boolean> => {
    for (let bytes = await first; bytes; bytes = await inner.read())
      if (!(await isTaken(writer.write(bytes), bytes.length))) return false
    return isTaken(writer.close())
  }
  /** So many bytes of the answer have come, or the program has got them. */
  const moved = (count: number): void => {
    if (isRefused && count > 0) endAfter(mostStall + LATE_MS)
  }
  const receive = async (): Promise<void> => {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      moved(next.value.length)
      for (let given = 0; given < next.value.length;) {
        const count = await inner.send(next.value.subarray(given))
        given += count
        moved(count)
      }
    }
    // An answer that was given up seems to end here too, and the program must not take it for a whole one.
    if (!abort.signal.aborted) await inner.finish()
  }
  const [sent, received] = [send(), receive()]
  const refused = async (): Promise<void> => {
    isRefused = true
    endAfter(mostStall + LATE_MS)
    // What the program goes on sending is lost.
    while (await inner.read()) continue
  }
  const left = async (): Promise<void> => {
    if (!(await sent)) await refused()
    await inner.gone()
  }
  const both = Promise.all([sent, Promise.race([received, left()])])
  try {
    await untilAborted(both, abort.signal)
  } finally {
    isOver = true
    clearTimeout(limit)
    both.catch(ignore)
    received.catch(ignore)
    void reader.cancel().catch(ignore)
    void writer.abort().catch(ignore)
  }
}
