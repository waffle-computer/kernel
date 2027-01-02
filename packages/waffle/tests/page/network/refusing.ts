/** The other side of `refused.c`, as another computer: it answers as soon as it hears anything, and takes nothing. */
import type { NetConnect } from "../../../browser/net/outbound.ts"
import { ECONNRESET } from "../../../core/control/errno.ts"
import { sleep } from "../../kernel/page/api/case.ts"

const ANSWER_BYTES = 20_000
/** So long the answer is still on its way after the page has heard that bytes were refused. */
const ON_ITS_WAY_MS = 20
/** What the first byte of a request wants, see `refused.c`. */
const Wants = { EndFirst: 0x65, AfterItsEnd: 0x68 } as const
/** As `byte_at` in `common.h` has them. */
const ANSWER = Uint8Array.from(
  { length: ANSWER_BYTES },
  (_, place) => (place * 31) ^ (place >> 8) ^ (place >> 16),
)

/** What the program sends is refused before anybody can have read the answer, or its end when it `EndFirst`. */
export const refusing: NetConnect = async ({ host, port }) => {
  const asked = Promise.withResolvers<number>()
  const over = Promise.withResolvers<void>()
  const reset = Object.assign(new Error("the connection was reset"), { code: ECONNRESET })
  let hasAnswered = false
  const readable = new ReadableStream<Uint8Array>(
    {
      async pull(answer) {
        const wants = await asked.promise
        if (!hasAnswered) {
          hasAnswered = true
          await sleep(ON_ITS_WAY_MS)
          return answer.enqueue(ANSWER.slice())
        }
        if (wants !== Wants.EndFirst) return answer.error(reset)
        answer.close()
        over.resolve()
      },
    },
    { highWaterMark: 0 },
  )
  let first: number | undefined
  const writable = new WritableStream<Uint8Array>({
    async write([byte]) {
      first ??= byte!
      if (first === Wants.AfterItsEnd) return
      asked.resolve(first)
      if (first === Wants.EndFirst) await over.promise
      throw reset
    },
    close() {
      asked.resolve(first!)
      throw reset
    },
  })
  return { readable, writable, remote: { address: host, port, family: "IPv4" } }
}
