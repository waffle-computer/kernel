/** A terminal of the leader, as another tab has it. */
import { outletOf, type Outlet } from "../../../../../core/control/outlet.ts"
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import type { Size } from "../../../own/terminals.ts"
import type { RemoteTerminal, TerminalFrame } from "../../../types/tabs.ts"
import { checked } from "../../terminals/size.ts"
import { NOTHING_YET } from "./kept-output.ts"
import { type Frames, type FromViewer, type Granted, ViewerSays } from "./messages.ts"
import { ownBytes } from "../../../../../core/own-bytes.ts"

const CAPTURE_MS = 2000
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
  readonly output: ReadableStream<TerminalFrame>
  private readonly outlet: Outlet<TerminalFrame>
  /** Its number in the messages. None without a channel to the leader. */
  copy: number | undefined
  /** Nobody looks at the tab. */
  private isPaused = false
  /** How many of the terminal's bytes were seen here. */
  private at = NOTHING_YET
  private generation = 0
  private request = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  /** Somebody waits for output. */
  private isWanted = false
  /** The leader has not answered yet. */
  private isAsked = false
  /** As long as the output has neither ended nor been cancelled. */
  private controller: ReadableStreamDefaultController<TerminalFrame> | undefined
  private size: Size | undefined
  /** Typed bytes that are on their way. */
  private keys = 0
  private room: PromiseWithResolvers<void> | undefined
  private isOver = false
  /** The last answer, awaiting confirmation that the leader accepted Leave. */
  private final: readonly TerminalFrame[] | undefined

  constructor(
    { id, title, isWritable }: Granted,
    private readonly format: string | undefined,
    private readonly say: (message: FromViewer) => void,
    private readonly onClose: () => void,
  ) {
    this.id = id
    this.title = title
    this.readOnly = !isWritable
    this.outlet = outletOf<TerminalFrame>(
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
  private ask(draining = false): void {
    const { copy } = this
    if (!this.isWanted || this.isAsked || (this.isPaused && !draining) || copy === undefined) return
    this.isAsked = true
    this.want(copy, this.format)
  }
  private want(copy: number, format: string | undefined): void {
    this.say({
      kind: ViewerSays.Want,
      copy,
      request: ++this.request,
      at: this.at,
      generation: this.generation,
      format,
    })
  }
  capturing(request: number): void {
    const { copy } = this
    if (copy === undefined || request !== this.request) return
    this.timer = setTimeout(() => this.want(copy, undefined), CAPTURE_MS)
  }
  take({ frames, request, final }: Frames): void {
    if (request !== this.request) return
    clearTimeout(this.timer)
    this.isWanted = false
    this.isAsked = final
    if (!final) return this.enqueue(frames)
    // A suspended page can receive a final answer after the leader has already retired it.
    this.final = frames
    if (this.copy !== undefined) this.say({ kind: ViewerSays.Leave, copy: this.copy })
  }
  finish(): void {
    if (!this.final) return
    this.enqueue(this.final)
    this.close()
  }
  private enqueue(frames: readonly TerminalFrame[]): void {
    const last = frames.at(-1)
    if (!last) return
    // Enqueuing can trigger another pull when several reads are outstanding.
    this.at = last.at + last.bytes.length
    this.generation = last.generation
    for (const frame of frames) this.controller?.enqueue(frame)
  }
  drain(): void {
    this.isWanted = true
    this.ask(true)
  }
  end(error?: VfsErrnoError): void {
    if (this.isOver) return
    this.isOver = true
    this.letGo()
    this.outlet.letGo()
    if (error) this.controller?.error(error)
    else this.controller?.close()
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
    clearTimeout(this.timer)
    this.copy = undefined
    this.final = undefined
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
    if (copy === undefined || this.isPaused || this.readOnly || this.final) return 0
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
    if (this.isOver || this.final) throw closed()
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
    if (copy !== undefined && !this.final) this.say({ kind: ViewerSays.Leave, copy })
    this.end()
    this.onClose()
  }
  async closeAndDrain(): Promise<void> {
    this.close()
  }
}

const closed = (): VfsErrnoError => new VfsErrnoError(Errno.EPIPE, CLOSED)
