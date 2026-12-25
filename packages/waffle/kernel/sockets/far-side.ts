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
 * already. Throws when either direction breaks, and when `abort` is aborted, which it does itself when nobody takes what a
 * program has left behind, see `MOST_STALL_MS`.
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
  const taken = async (work: Promise<void>, count = STEP): Promise<void> => {
    const most = mostStall * Math.ceil(count / STEP)
    if (!(await inner.outlasts(work))) limit = setTimeout(() => abort.abort(), most)
    await work
    clearTimeout(limit)
  }
  const send = async (): Promise<void> => {
    for (let bytes = await first; bytes; bytes = await inner.read())
      await taken(writer.write(bytes), bytes.length)
    await taken(writer.close())
  }
  const receive = async (): Promise<void> => {
    for (let next = await reader.read(); !next.done; next = await reader.read())
      await inner.write(next.value)
    await inner.finish()
  }
  const [sent, received] = [send(), receive()]
  const both = Promise.all([sent, Promise.race([received, sent.then(() => inner.gone())])])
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
