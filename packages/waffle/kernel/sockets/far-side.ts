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
 * An answer may stand still for as long when its program goes on sending to a computer that takes nothing more.
 */
export const MOST_STALL_MS = 10_000
export const STEP = 16_384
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
 * aborted, which it does itself when something takes too long, see `MOST_STALL_MS`.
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
  /** When the program last got some of the answer. */
  let moved = 0
  /** False when the other computer takes nothing more. */
  const isTaken = async (work: Promise<void>, count = STEP): Promise<boolean> => {
    const most = mostStall * Math.ceil(count / STEP)
    const taking = work.then(
      () => true,
      () => false,
    )
    if (!(await inner.outlasts(taking))) limit = setTimeout(() => abort.abort(), most)
    const answer = await taking
    clearTimeout(limit)
    return answer
  }
  const send = async (): Promise<boolean> => {
    for (let bytes = await first; bytes; bytes = await inner.read())
      if (!(await isTaken(writer.write(bytes), bytes.length))) return false
    return isTaken(writer.close())
  }
  /** What the program goes on sending is lost now. One that never reads the answer hears of the reset after a while. */
  const lose = async (): Promise<void> => {
    moved = performance.now()
    while (await inner.read()) if (performance.now() - moved > mostStall) abort.abort()
  }
  const receive = async (): Promise<void> => {
    for (let next = await reader.read(); !next.done; next = await reader.read())
      for (let given = 0; given < next.value.length; moved = performance.now())
        given += await inner.send(next.value.subarray(given))
    // An answer that was given up seems to end here too, and the program must not take it for a whole one.
    if (!abort.signal.aborted) await inner.finish()
  }
  const [sent, received] = [send(), receive()]
  const left = async (): Promise<void> => {
    if (!(await sent)) await lose()
    await inner.gone()
  }
  const both = Promise.all([sent, Promise.race([received, left()])])
  try {
    await untilAborted(both, abort.signal)
  } finally {
    clearTimeout(limit)
    both.catch(ignore)
    received.catch(ignore)
    void reader.cancel().catch(ignore)
    void writer.abort().catch(ignore)
  }
}
