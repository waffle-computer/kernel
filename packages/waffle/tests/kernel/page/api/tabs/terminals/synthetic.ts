import type { BootedTerminal } from "../../../../../../kernel/page/types/terminals.ts"
const [enc, dec] = [new TextEncoder(), new TextDecoder()]
export const bytesOf = (text: string): Uint8Array => enc.encode(text)
/** So many keys of another tab may be on their way. */
export const KEYS = 16 * 1024
const CLOSED = "Terminal is closed"

export class PlayedTerminal implements BootedTerminal {
  readonly ready
  readonly output: ReadableStream<Uint8Array>
  readonly sizes: string[] = []
  typed = ""
  /** So many keys have room. */
  room = Number.POSITIVE_INFINITY
  /** How often somebody has waited for room, and still waits. */
  waiting = 0
  /** How often somebody has asked for output. */
  reads = 0
  private readonly pieces: Uint8Array[] = []
  private failure: Error | undefined
  private isClosed = false
  private isDrained = false
  private wake = (): void => {}
  private hasRoom = Promise.withResolvers<void>()
  private readonly drained = Promise.withResolvers<void>()

  constructor(load: Promise<unknown> = Promise.resolve()) {
    this.ready = load.then(() => ({ slavePath: "/dev/pts/0", generation: 1 }))
    this.ready.catch(() => {})
    this.output = new ReadableStream<Uint8Array>(
      {
        pull: async (output) => {
          this.reads++
          await load
          const bytes = await this.next()
          if (bytes) output.enqueue(bytes)
          else output.close()
        },
      },
      { highWaterMark: 0 },
    )
  }
  private async next(): Promise<Uint8Array | undefined> {
    while (this.pieces.length === 0 && !this.isDrained && !this.failure)
      await new Promise<void>((resolve) => (this.wake = resolve))
    if (this.failure) throw this.failure
    return this.pieces.shift()
  }
  print(text: string): void {
    this.pieces.push(bytesOf(text))
    this.wake()
  }
  fail(error: Error): void {
    this.failure = error
    this.wake()
  }
  /** Its programs have printed all that they had. */
  drain(): void {
    this.drained.resolve()
  }
  open(room = Number.POSITIVE_INFINITY): void {
    this.room = room
    if (room === 0) return
    this.waiting = 0
    this.hasRoom.resolve()
    this.hasRoom = Promise.withResolvers()
  }

  write(bytes: Uint8Array): number {
    if (this.isClosed) throw new Error(CLOSED)
    const taken = bytes.subarray(0, Math.min(bytes.length, this.room))
    this.room -= taken.length
    this.typed += dec.decode(taken)
    return taken.length
  }
  async writable(): Promise<void> {
    if (this.isClosed) throw new Error(CLOSED)
    if (this.room > 0) return
    this.waiting++
    await this.hasRoom.promise
  }
  resize(cols: number, rows: number): void {
    this.sizes.push(`${cols}x${rows}`)
  }
  private takeNoKeys(): void {
    this.isClosed = true
    this.hasRoom.promise.catch(() => {})
    this.hasRoom.reject(new Error(CLOSED))
  }
  close(): void {
    this.takeNoKeys()
    this.isDrained = true
    this.wake()
  }
  async closeAndDrain(): Promise<void> {
    this.takeNoKeys()
    await this.drained.promise
    this.isDrained = true
    this.wake()
  }
}

