/** Messages between event loops, in memory of the simulator. They are text, and arrive in the order of one sender. */
import { C, MAIL_AT, MAIL_WORDS, MAX_MAILS } from "./control.ts"

enum M {
  FROM = 0,
  TO = 1,
  /** Where its text begins, and how many bytes it has. */
  AT = 2,
  LENGTH = 3,
  IS_READ = 4,
}
export interface Letter {
  readonly from: number
  readonly data: unknown
}

export class Mail {
  private readonly bytes: Uint8Array
  constructor(
    private readonly c: Int32Array,
    text: SharedArrayBuffer,
  ) {
    this.bytes = new Uint8Array(text)
  }
  send(from: number, to: number, data: unknown): void {
    const { c, bytes } = this
    const text = new TextEncoder().encode(JSON.stringify(data))
    const [number, at] = [c[C.MAILS]!, c[C.MAIL_BYTES]!]
    if (number === MAX_MAILS || at + text.length > bytes.length)
      throw new Error("too many messages for the scheduler")
    bytes.set(text, at)
    c.set([from, to, at, text.length, 0], MAIL_AT + number * MAIL_WORDS)
    c[C.MAILS] = number + 1
    c[C.MAIL_BYTES] = at + text.length
  }
  /** The next message of each sender, by its place in the list. */
  *due(me: number): Generator<number> {
    const senders = new Set<number>()
    for (let i = 0; i < this.c[C.MAILS]!; i++) {
      const at = MAIL_AT + i * MAIL_WORDS
      if (
        this.c[at + M.TO] !== me ||
        this.c[at + M.IS_READ] !== 0 ||
        senders.has(this.c[at + M.FROM]!)
      )
        continue
      senders.add(this.c[at + M.FROM]!)
      yield i
    }
  }
  take(i: number): Letter {
    const { c } = this
    const at = MAIL_AT + i * MAIL_WORDS
    c[at + M.IS_READ] = 1
    const start = c[at + M.AT]!
    const text = new TextDecoder().decode(this.bytes.slice(start, start + c[at + M.LENGTH]!))
    return { from: c[at + M.FROM]!, data: JSON.parse(text) as unknown }
  }
}
