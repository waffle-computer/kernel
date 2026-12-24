/** A terminal of the leader, as another tab has it. It has the same shape as a terminal of its own. */
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import type { Size } from "../../../own/terminals.ts"
import type { RemoteTerminal } from "../../../types/tabs.ts"
import { checked } from "../../terminals/size.ts"
import { NOTHING_YET } from "./kept-output.ts"
import { type Ended, type FromViewer, type Granted, type Output, ViewerSays } from "./messages.ts"

/** `ESC c`: a screen starts anew. */
const RESET = Uint8Array.of(0x1b, 0x63)
/** So many bytes may be on their way to the terminal. Whoever pastes more has to come back with the rest. */
const MOST_KEYS = 16 * 1024
const CLOSED = "The view of this terminal is closed"
const NO_KEYS = "This view may not type into the terminal"

export class Remote implements RemoteTerminal {
  readonly id: string
  readonly title: string
  readonly readOnly: boolean
  readonly output: ReadableStream<Uint8Array>
  /** Its number in the messages. None while nobody looks at the tab. */
  copy: number | undefined
  /** How many of the terminal's bytes were seen here. */
  private at = NOTHING_YET
  /** Somebody waits for output. */
  private isWanted = false
  /** As long as the output has neither ended nor been cancelled. */
  private controller: ReadableStreamDefaultController<Uint8Array> | undefined
  private size: Size | undefined
  /** Typed bytes that are on their way. */
  private keys = 0
  private room: PromiseWithResolvers<void> | undefined
  private isOver = false

  constructor(
    { id, title, isWritable }: Granted,
    private readonly say: (message: FromViewer) => void,
    /** The app closes it, and it had this number. */
    private readonly onClose: (copy: number | undefined) => void,
  ) {
    this.id = id
    this.title = title
    this.readOnly = !isWritable
    this.output = new ReadableStream<Uint8Array>(
      {
        start: (controller) => void (this.controller = controller),
        pull: () => this.want(),
        cancel: () => {
          this.controller = undefined
          this.close()
        },
      },
      { highWaterMark: 0 },
    )
  }

  // Output

  /** Whoever reads asks for more when it is through with this. */
  private want(): void {
    this.isWanted = true
    if (this.copy !== undefined) this.say({ kind: ViewerSays.Want, copy: this.copy, at: this.at })
  }
  take({ from, bytes, isFresh }: Output): void {
    this.isWanted = false
    this.at = from + bytes.length
    this.controller?.enqueue(isFresh ? onEmptyScreen(bytes) : bytes)
  }
  /** The terminal is over. Whoever reads still gets the rest. */
  finish({ from, start, bytes }: Ended): void {
    const isFresh = this.at < from
    const rest = bytes.subarray((isFresh ? start : this.at) - from)
    if (isFresh) this.controller?.enqueue(onEmptyScreen(rest))
    else if (rest.length > 0) this.controller?.enqueue(rest)
    this.end()
  }
  end(): void {
    if (this.isOver) return
    this.isOver = true
    this.copy = undefined
    this.controller?.close()
    this.controller = undefined
    this.room?.reject(closed())
  }

  // While somebody looks at the tab

  /** Goes on where it was. */
  resume(copy: number): void {
    this.copy = copy
    if (this.size) this.say({ kind: ViewerSays.Size, copy, ...this.size })
    if (this.isWanted) this.want()
    this.typed(this.keys)
  }
  pause(): void {
    this.copy = undefined
  }

  // Keys and size

  write(bytes: Uint8Array): number {
    if (!(bytes instanceof Uint8Array)) throw new TypeError("Terminal write expects a Uint8Array")
    const { copy } = this
    if (copy === undefined || this.readOnly) return 0
    // A copy, because all of the app's buffer would be sent with a part of it.
    const taken = bytes.slice(0, MOST_KEYS - this.keys)
    if (taken.length === 0) return 0
    this.keys += taken.length
    this.say({ kind: ViewerSays.Type, copy, bytes: taken })
    return taken.length
  }
  /** So many need no room any more. */
  typed(count: number): void {
    this.keys -= count
    this.room?.resolve()
    this.room = undefined
  }
  async writable(): Promise<void> {
    if (this.readOnly) throw new VfsErrnoError(Errno.EPIPE, NO_KEYS)
    if (this.isOver) throw closed()
    if (this.copy !== undefined && this.keys < MOST_KEYS) return
    this.room ??= Promise.withResolvers()
    await this.room.promise
  }
  resize(cols: number, rows: number): void {
    const size = checked(cols, rows)
    this.size = size
    if (this.copy !== undefined) this.say({ kind: ViewerSays.Size, copy: this.copy, ...size })
  }
  close(): void {
    if (this.isOver) return
    const { copy } = this
    if (copy !== undefined) this.say({ kind: ViewerSays.Leave, copy })
    this.end()
    this.onClose(copy)
  }
  async closeAndDrain(): Promise<void> {
    this.close()
  }
}

const closed = (): VfsErrnoError => new VfsErrnoError(Errno.EPIPE, CLOSED)
function onEmptyScreen(bytes: Uint8Array): Uint8Array {
  const all = new Uint8Array(RESET.length + bytes.length)
  all.set(RESET)
  all.set(bytes, RESET.length)
  return all
}
