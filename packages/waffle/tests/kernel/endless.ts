/** Answers that their server never ends. */
import { joined, Section, u32 } from "../../kernel/worker/wasm-code.ts"

type Bytes = Uint8Array<ArrayBuffer>
export interface Endless {
  readonly answer: Response
  /** Whoever asked has closed the connection. */
  readonly closed: Promise<void>
}
const PART = new Uint8Array(16 * 1024)
const PAUSE_MS = 5
/** More than any test waits for, and less than the largest module that a browser takes. */
const ANNOUNCED_BYTES = 1 << 28

/** `first`, and then zeros for as long as somebody reads. */
function endless(first: Bytes, type: string, status: number): Endless {
  const { promise: closed, resolve } = Promise.withResolvers<void>()
  const body = new ReadableStream<Bytes>({
    start: (stream) => stream.enqueue(first),
    async pull(stream) {
      await Bun.sleep(PAUSE_MS)
      stream.enqueue(PART)
    },
    cancel: () => resolve(),
  })
  return { answer: new Response(body, { status, headers: { "Content-Type": type } }), closed }
}
/** A server's own page in place of a file. */
export const endlessPage = (status = 200): Endless =>
  endless(new TextEncoder().encode("<!doctype html>"), "text/html", status)
/** The right file, and then a section without a name, which no compiler minds. */
export const endlessModule = (module: Bytes): Endless =>
  endless(joined([module, [Section.CUSTOM], u32(ANNOUNCED_BYTES)]), "application/wasm", 200)
