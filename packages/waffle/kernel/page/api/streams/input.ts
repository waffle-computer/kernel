/** The input of a command: bytes, or a stream that is read only as fast as the program takes it. */
import type { CommandOptions } from "../../types/commands.ts"
import type { TurnShare } from "../../own/turns.ts"
import { PIPE_BYTES, type PipeEnd } from "./pipe-end.ts"

/** A source that takes longer for a chunk is a slow one. */
const SLOW_MS = 5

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
  private readonly open: (() => ReadableStream<Uint8Array>) | undefined
  private source: Source | undefined
  private stopped = false

  /** The command owns a stream from here on. */
  constructor(stdin: CommandOptions["stdin"]) {
    if (typeof stdin === "function") this.open = stdin
    if (stdin instanceof Uint8Array) this.bytes = stdin
    if (stdin instanceof ReadableStream) this.source = stdin.getReader()
  }
  /** Until there is no more, or until nobody takes it. Throws what the source has failed with. */
  async feed(end: PipeEnd, share: TurnShare): Promise<void> {
    if (this.open && (await end.whenReading()) && !this.stopped) {
      const open = this.open
      this.source = open().getReader()
    }
    if (this.bytes) await push(end, this.bytes, share)
    if (this.source) await pump(end, this.source, share)
    await end.close()
  }
  /** Nobody reads the input any more. A source that is at its end doesn't hear of it. */
  stop(): void {
    this.stopped = true
    if (this.source) giveUp(this.source)
  }
}

/**
 * False when nobody takes them. They aren't copied before they find room. So when the page sends their buffer away or shrinks
 * it meanwhile, the rest is lost. Then the command has to fail, because its program would take that for the end.
 */
async function push(end: PipeEnd, bytes: Uint8Array, share: TurnShare): Promise<boolean> {
  const { length } = bytes
  if (isGone(bytes)) return lose(end)
  for (let at = 0; at < length;) {
    if (bytes.length < length) return lose(end)
    const count = await end.write(bytes.subarray(at, at + PIPE_BYTES))
    if (count === undefined) return false
    at += count
    await share.spend(count)
  }
  return true
}
/** Somebody has sent its buffer away, so nothing says how long it was. Shared memory can't be sent. */
const isGone = ({ buffer }: Uint8Array): boolean => (buffer as ArrayBuffer).detached
/** The rest of the input is lost. When nobody would have read it, that is no failure. */
async function lose(end: PipeEnd): Promise<false> {
  if (await end.isUnread()) return false
  throw new TypeError("Command stdin was transferred or shrunk before the program had all of it")
}
/**
 * What the source gives next. A write finds out by itself that nobody reads any more. A source that takes its time hears of it
 * at once, and has no more then. Watching for that costs a lock at each wake, so it doesn't happen while bytes flow.
 */
async function nextOf(end: PipeEnd, source: Source): ReturnType<Source["read"]> {
  let isHere = false
  const watch = async (): Promise<void> => {
    await end.unread(() => isHere)
    if (!isHere) giveUp(source)
  }
  // It fails only when the runtime ends, and then `stop` tells the source.
  const timer = setTimeout(() => void watch().catch(() => {}), SLOW_MS)
  try {
    return await source.read()
  } finally {
    isHere = true
    clearTimeout(timer)
  }
}
async function pump(end: PipeEnd, source: Source, share: TurnShare): Promise<void> {
  for (;;) {
    const { done, value } = await nextOf(end, source)
    if (done) return
    if (!(value instanceof Uint8Array)) throw new TypeError("Command stdin requires byte chunks")
    if (!(await push(end, value, share))) return giveUp(source)
    // An empty chunk counts too, because a source can have any number of them ready.
    if (value.length === 0) await share.spend(0)
  }
}
