/** A terminal of the leader, as another tab has it. It has the same shape as a terminal of its own. */
import { outletOf, type Outlet } from "../../../../../core/control/outlet.ts"
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import type { Size } from "../../../own/terminals.ts"
import type { RemoteTerminal } from "../../../types/tabs.ts"
import { checked } from "../../terminals/size.ts"
import { NOTHING_YET } from "./kept-output.ts"
import { type Ended, type FromViewer, type Granted, type Output, ViewerSays } from "./messages.ts"
import { ownBytes } from "../../../../../core/own-bytes.ts"

/** `ESC c`: a screen starts anew. */
const RESET = Uint8Array.of(0x1b, 0x63)
/** So many bytes may be on their way to the terminal. Whoever pastes more has to come back with the rest. */
const MOST_KEYS = 16 * 1024
const CLOSED = "The view of this terminal is closed"
const NO_KEYS = "This view may not type into the terminal"
/** Nothing comes from the leader before somebody wants it. */
const AHEAD = 0

export class Remote implements RemoteTerminal {
  readonly id: string
  readonly title: string
  readonly readOnly: boolean
  readonly output: ReadableStream<Uint8Array>
  private readonly outlet: Outlet
  /** Its number in the messages. None without a channel to the leader. */
  copy: number | undefined
  /** Nobody looks at the tab. */
  private isPaused = false
  /** How many of the terminal's bytes were seen here. */
  private at = NOTHING_YET
  /** Somebody waits for output. */
  private isWanted = false
  /** The leader has not answered yet. */
  private isAsked = false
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
    this.outlet = outletOf(
      {
        start: (controller) => void (this.controller = controller),
        pull: () => {
          this.isWanted = true
          this.ask()
        },
        cancel: () => {
          this.controller = undefined
          this.close()
        },
      },
      AHEAD,
    )
    this.output = this.outlet.output
  }

  // Output

  /** One question at a time, however many read. Two would get the same bytes twice. */
  private ask(): void {
    const { copy, at } = this
    if (!this.isWanted || this.isAsked || this.isPaused || copy === undefined) return
    this.isAsked = true
    this.say({ kind: ViewerSays.Want, copy, at })
  }
  /** Whoever reads asks for more when it is through with this. */
  take({ from, bytes, isFresh }: Output): void {
    this.isWanted = this.isAsked = false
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
    this.outlet.letGo()
    this.controller?.close()
    this.controller = undefined
    this.room?.reject(closed())
  }

  // While somebody looks at the tab

  /** Has this number from now on. */
  begin(copy: number): void {
    this.copy = copy
    this.isAsked = false
    this.goOn()
  }
  /** The leader doesn't hear it any more. */
  letGo(): void {
    this.copy = undefined
  }
  /** Takes no keys and asks for nothing. Keys that are on their way go on. */
  pause(): void {
    this.isPaused = true
  }
  resume(): void {
    if (!this.isPaused) return
    this.isPaused = false
    this.goOn()
  }
  /** Where it was. */
  private goOn(): void {
    if (this.size) this.tell(this.size)
    this.ask()
    this.giveRoom()
  }

  // Keys and size

  write(bytes: Uint8Array): number {
    if (!(bytes instanceof Uint8Array)) throw new TypeError("Terminal write expects a Uint8Array")
    const { copy } = this
    if (copy === undefined || this.isPaused || this.readOnly) return 0
    // A copy, because all of the app's buffer would be sent with a part of it.
    const taken = ownBytes(bytes.subarray(0, MOST_KEYS - this.keys))
    if (taken.length === 0) return 0
    this.keys += taken.length
    this.say({ kind: ViewerSays.Type, copy, bytes: taken })
    return taken.length
  }
  /** So many need no room any more. */
  typed(count: number): void {
    this.keys -= count
    this.giveRoom()
  }
  /** The leader has not said yet what became of all keys. */
  get hasKeys(): boolean {
    return this.keys > 0
  }
  private get hasRoom(): boolean {
    return this.copy !== undefined && !this.isPaused && this.keys < MOST_KEYS
  }
  private giveRoom(): void {
    if (!this.hasRoom) return
    this.room?.resolve()
    this.room = undefined
  }
  async writable(): Promise<void> {
    if (this.readOnly) throw new VfsErrnoError(Errno.EPIPE, NO_KEYS)
    if (this.isOver) throw closed()
    if (this.hasRoom) return
    this.room ??= Promise.withResolvers()
    await this.room.promise
  }
  resize(cols: number, rows: number): void {
    this.size = checked(cols, rows)
    this.tell(this.size)
  }
  private tell(size: Size): void {
    const { copy } = this
    if (copy !== undefined && !this.isPaused) this.say({ kind: ViewerSays.Size, copy, ...size })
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
