/** The input of a command: bytes, or a stream that is read only as fast as the program takes it. */
import type { CommandOptions } from "../../types/commands.ts"
import type { TurnShare } from "../../own/turns.ts"
import { PIPE_BYTES, type PipeEnd } from "./pipe-end.ts"

type Source = ReadableStreamDefaultReader<Uint8Array>

/**
 * Takes a stream that no command will read, and tells its source so. It stays locked, like one that was read. What the source
 * thinks of it changes nothing for the command.
 */
function giveUp(source: Source): void {
  source.cancel().catch(() => {})
}

export class Input {
  private readonly bytes: Uint8Array | undefined
  private readonly source: Source | undefined

  /** The command owns a stream from here on. */
  constructor(stdin: CommandOptions["stdin"]) {
    if (stdin instanceof Uint8Array) this.bytes = stdin
    if (stdin instanceof ReadableStream) this.source = stdin.getReader()
  }
  /** Until there is no more, or until nobody takes it. Throws what the source has failed with. */
  async feed(end: PipeEnd, share: TurnShare): Promise<void> {
    if (this.bytes) await push(end, this.bytes, share)
    if (this.source) {
      // A source that has nothing to give would not hear of it by a write. When the runtime ends, `stop` tells it.
      end.unread().then(
        () => this.stop(),
        () => {},
      )
      await pump(end, this.source, share)
    }
    await end.close()
  }
  /** Nobody reads the input any more. A source that is at its end doesn't hear of it. */
  stop(): void {
    if (this.source) giveUp(this.source)
  }
}

/** False when nobody takes them. */
async function push(end: PipeEnd, bytes: Uint8Array, share: TurnShare): Promise<boolean> {
  for (let at = 0; at < bytes.length;) {
    const count = await end.write(bytes.subarray(at, at + PIPE_BYTES))
    if (count === 0) return false
    at += count
    await share.spend(count)
  }
  return true
}
async function pump(end: PipeEnd, source: Source, share: TurnShare): Promise<void> {
  for (;;) {
    const { done, value } = await source.read()
    if (done) return
    if (!(value instanceof Uint8Array)) throw new TypeError("Command stdin requires byte chunks")
    if (!(await push(end, value, share))) return giveUp(source)
    // An empty chunk counts too, because a source can have any number of them ready.
    if (value.length === 0) await share.spend(0)
  }
}
