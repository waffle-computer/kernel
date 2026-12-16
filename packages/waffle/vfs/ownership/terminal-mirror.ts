/**
 * One view's copy of a shared terminal: its output window, its scrollback resets and its input
 * window. Views load it with the registry, so a page that only shares a terminal never does. See
 * docs/guides/runtime-views.md.
 */
import type { ShareMirror, Size, TerminalShare } from "./terminal-share.js"
import {
  MIRROR_INPUT_BYTES,
  ViewMessageKind,
  type LeaderMessage,
  type TerminalInfo,
} from "./view-protocol.js"

/** What a mirror needs from the view it belongs to. */
export interface MirrorViewer {
  send(message: LeaderMessage): void
  /** End the whole view: the viewer broke the protocol. */
  refuse(message: string): void
}

/**
 * One view's copy of one shared terminal. Output spends the view's window and the view returns
 * it as it reads. Output that does not fit marks the view behind, and it gets none until it has
 * read everything it was sent; then it gets one `reset` with the scrollback. Nothing here waits,
 * so the terminal's reader never waits on a view.
 */
export class TerminalMirror implements ShareMirror {
  /** Bytes sent and not yet returned. */
  private outstanding = 0
  private behind = false
  /** Input received and not yet acknowledged. */
  private unacknowledged = 0
  /** The last thing the view got was an empty reset: another one would change nothing. */
  private blank = false
  private closed = false

  /** A new view of `share`, its `generation`th copy of a terminal. It gets nothing until `reset()`. */
  constructor(
    private readonly share: TerminalShare,
    private readonly viewer: MirrorViewer,
    readonly writable: boolean,
    readonly generation: number,
  ) {
    share.attach(this)
  }

  get id(): string {
    return this.share.id
  }

  get info(): TerminalInfo {
    return {
      id: this.share.id,
      gen: this.generation,
      title: this.share.title,
      writable: this.writable,
    }
  }

  /** Replace the view's screen with the scrollback, unless both are empty already. */
  reset(): void {
    if (this.closed) return
    const snapshot = this.share.snapshot()
    if (snapshot.length === 0 && this.blank) return
    this.blank = snapshot.length === 0
    this.outstanding += snapshot.length
    this.viewer.send({ kind: ViewMessageKind.Reset, term: this.id, snapshot })
  }

  /**
   * Send `chunk`, or fall behind if it does not fit. A view with nothing outstanding is reset at
   * once: no credit would come back to end the stall, and the ring already holds `chunk`.
   */
  output(chunk: Uint8Array): void {
    if (this.closed || this.behind) return
    if (this.outstanding + chunk.length > this.share.window) {
      if (this.outstanding === 0) this.reset()
      else this.behind = true
      return
    }
    this.outstanding += chunk.length
    this.blank = false
    this.viewer.send({ kind: ViewMessageKind.Output, term: this.id, bytes: chunk })
  }

  credit(bytes: number): void {
    if (bytes > this.outstanding) {
      this.viewer.refuse("A view returned more output credit than it was sent")
      return
    }
    this.outstanding -= bytes
    if (!this.behind || this.outstanding > 0) return
    this.behind = false
    this.reset()
  }

  input(bytes: Uint8Array): void {
    if (!this.writable) {
      this.viewer.refuse("A view typed into a terminal it may only watch")
      return
    }
    if (this.unacknowledged + bytes.length > MIRROR_INPUT_BYTES) {
      this.viewer.refuse("A view sent more input than its window")
      return
    }
    this.unacknowledged += bytes.length
    this.share.typed(this)
    void this.share.write(bytes).then((written) => this.acknowledge(written))
  }

  resize(size: Size): void {
    if (!this.closed) this.share.resize(this, size)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.share.leave(this)
  }

  private acknowledge(bytes: number): void {
    this.unacknowledged -= bytes
    if (!this.closed) this.viewer.send({ kind: ViewMessageKind.InputAck, term: this.id, bytes })
  }
}
