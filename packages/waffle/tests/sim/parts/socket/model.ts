/**
 * What sockets of one computer do, written from what Linux says in its manual pages and does in `af_unix.c` and `tcp.c`. Each call
 * is one function here. It says what the call comes to at this moment, and changes nothing until somebody asks for that. So the
 * rules can also ask what a call that sleeps would come to now.
 */
import { AREA } from "../../../../kernel/core/area.ts"
import { Errno, NetErrno, PIPE_BUF, SMALL_PIPE_BYTES } from "../../../kernel/core.ts"
import { Queue, type Run } from "../runs.ts"

export enum Comes {
  /** It has to wait, or hears that it would have to. */
  WAITS = 0,
  /** It says this. */
  ANSWERS = 1,
  /** It moves so many bytes, and says that number. */
  MOVES = 2,
}
/** What a call comes to. */
export type Result =
  | { readonly comes: Comes.WAITS }
  | { readonly comes: Comes.ANSWERS; readonly answer: number; readonly change: () => void }
  | { readonly comes: Comes.MOVES; readonly bytes: number; readonly change: () => void }
const WAIT: Result = { comes: Comes.WAITS }
const nothing = (): void => {}
const says = (answer: number, change = nothing): Result => ({
  comes: Comes.ANSWERS,
  answer,
  change,
})

/** What `shutdown` ends. */
export enum Shut {
  READ = 1,
  WRITE = 2,
  BOTH = 3,
}
enum Stage {
  NEW = 0,
  CONNECTED = 1,
  /** Nobody listened, and only the next `connect` says so. */
  REFUSED = 2,
  /** The other side has reset it, and one of the internet is no connection any more. */
  RESET = 3,
}

/** One side of a connection, or a socket that will be one. */
export class End {
  /** What the other side has sent and nobody has read. */
  readonly inbox = new Queue<Run>()
  /** The other side, as long as that is open. */
  peer: End | undefined
  /** How many bytes find room in there. */
  room: number = SMALL_PIPE_BYTES
  /** It takes no more, or sends no more. */
  private isDeaf = false
  private isMute = false
  /** The other side sends no more. */
  private isOver = false
  /** It has said itself that it sends no more. */
  private hasEnded = false
  /** What the next call hears that asks, or 0. */
  private error = 0
  private stage = Stage.NEW
  constructor(private readonly isLocal: boolean) {}

  private stop(how: Shut): void {
    if (how & Shut.READ) this.isDeaf = true
    if (how & Shut.WRITE) this.isMute = true
  }
  private tells(): Result {
    return says(-this.error, () => (this.error = 0))
  }

  // Connecting

  /**
   * `isPatient` when the call may wait, and `hasPipes` when there are some for one more connection.
   *
   * At a port this follows the kernel, and not Linux. Without waiting Linux says `EINPROGRESS` there whenever somebody listens, and
   * `EALREADY` the next time while the queue is full. The kernel connects at once, or refuses with `EAGAIN` when the queue is full, as
   * Linux does at a name. That is on purpose, see "A full loopback backlog" in `docs/host-abi.md`.
   */
  connect(listener: Listener, isPatient: boolean, hasPipes: boolean): Result {
    if (this.stage === Stage.CONNECTED || this.stage === Stage.RESET) return says(-NetErrno.ISCONN)
    if (this.stage === Stage.REFUSED) return this.hearsOfRefusal()
    if (!listener.isTaking) return isPatient || this.isLocal ? REFUSED : this.isRefusedLater()
    if (listener.isFull) return WAIT
    return hasPipes ? says(0, () => this.join(listener)) : says(-Errno.NFILE)
  }
  private isRefusedLater(): Result {
    return says(-NetErrno.INPROGRESS, () => {
      this.stage = Stage.REFUSED
      this.error = NetErrno.CONNREFUSED
      this.stop(Shut.BOTH)
    })
  }
  private hearsOfRefusal(): Result {
    return says(-(this.error || NetErrno.CONNABORTED), () => {
      this.stage = Stage.NEW
      this.error = 0
      this.isDeaf = this.isMute = false
    })
  }
  private join(listener: Listener): void {
    const child = new End(this.isLocal)
    child.peer = this
    this.peer = child
    child.stage = this.stage = Stage.CONNECTED
    listener.queue.push(child)
  }

  // Bytes

  /** What has come can be read, whatever has happened since. No read here is for more than one step of the kernel brings. */
  read(most: number, got: (runs: readonly Run[]) => void): Result {
    const { inbox } = this
    if (inbox.held > 0) {
      const bytes = Math.min(most, inbox.held)
      return { comes: Comes.MOVES, bytes, change: () => got(inbox.take(bytes)) }
    }
    // Whoever has seen the end doesn't hear that a write drew a reset later.
    if (this.error !== 0 && this.error !== Errno.PIPE) return this.tells()
    return this.isDeaf || this.isOver ? says(0) : WAIT
  }
  /**
   * The last `bytes` of a write, as far as one step takes them. `isLater` when some of it is on its way already, and `hasWaited` when
   * it has slept. What it needs for up to `PIPE_BUF` bytes is room for all of them.
   */
  write(
    bytes: number,
    isLater: boolean,
    hasWaited: boolean,
    sent: (count: number) => void,
  ): Result {
    const { error, isLocal, peer } = this
    // A local socket says first that it is broken, but for a call that has begun.
    if (error !== 0 && (!isLocal || isLater || hasWaited))
      // The program hears of the bytes that went, and with its next call of this.
      return isLater && !isLocal ? BROKEN : this.tells()
    if (this.isMute) return isLater ? BROKEN : says(-Errno.PIPE)
    // Nobody is there any more, and only the answer to these bytes says so.
    if (!peer) return says(bytes, () => this.isReset(Errno.PIPE))
    const room = peer.room - peer.inbox.held
    const least = bytes > PIPE_BUF || isLater ? 1 : bytes
    if (room < least) return WAIT
    const count = Math.min(bytes, room, AREA.STAGE_BYTES)
    return { comes: Comes.MOVES, bytes: count, change: () => sent(count) }
  }
  /** The other side is one of the internet and has shut down both ways itself, see `SocketKnown.LATE_BYTES`. */
  get isTooLate(): boolean {
    const { peer } = this
    return peer !== undefined && !peer.isLocal && peer.hasEnded && peer.isDeaf
  }
  /** Whether there is too little room to call a writer that sleeps. It isn't called for a few bytes. */
  isShort(bytes: number): boolean {
    const { peer } = this
    return peer !== undefined && peer.room - peer.inbox.held < Math.min(bytes, PIPE_BUF)
  }

  // The end

  /** Linux says `ENOTCONN` then, see `SocketKnown.SHUT_AFTER_RESET`. */
  get wasReset(): boolean {
    return this.stage === Stage.RESET
  }
  shutdown(how: Shut, works: () => void): Result {
    const isGone = !this.isLocal && this.hasEnded && this.isOver
    if (isGone || !(this.stage === Stage.CONNECTED || this.wasReset)) return says(-NetErrno.NOTCONN)
    return says(0, () => {
      works()
      this.shut(how)
    })
  }
  private shut(how: Shut): void {
    const { peer } = this
    this.stop(how)
    if (how & Shut.WRITE) this.hasEnded = true
    if (peer && how & Shut.WRITE) peer.isOver = true
    // Only a local socket tells the other side that nobody reads.
    if (peer && this.isLocal && how & Shut.READ) peer.isMute = true
  }
  private isReset(error: Errno | NetErrno): void {
    this.stop(Shut.BOTH)
    this.error = error
    if (!this.isLocal) this.stage = Stage.RESET
  }
  /** `isDropped` when nobody has ever accepted it. */
  close(isDropped = false): void {
    const { peer, isLocal, hasEnded, inbox } = this
    if (!peer) return
    this.peer = peer.peer = undefined
    peer.isOver = true
    const isLost = isDropped || inbox.held > 0
    if (isLocal) peer.stop(Shut.BOTH)
    if (!isLost || (!isLocal && hasEnded && peer.hasEnded)) return
    peer.isReset(!isLocal && hasEnded ? Errno.PIPE : NetErrno.CONNRESET)
  }
}
const REFUSED = says(-NetErrno.CONNREFUSED)
/** Beside a part that went a program hears of no error, and gets no signal for one. */
const BROKEN = says(-NetErrno.CONNRESET)

export class Listener {
  /** Connections that nobody has accepted, the oldest first. */
  queue: End[] = []
  private isListening = true
  private isDeaf = false
  constructor(
    private readonly isLocal: boolean,
    /** What `listen` was told. */
    private backlog: number,
  ) {}
  get isTaking(): boolean {
    return this.isListening && !this.isDeaf
  }
  /** One more than `listen` was told finds room, as on Linux. */
  get isFull(): boolean {
    return this.queue.length > this.backlog
  }
  listen(backlog: number): Result {
    return says(0, () => {
      this.backlog = backlog
      this.isListening = true
    })
  }
  accept(isPatient: boolean, got: (end: End) => void): Result {
    if (!this.isListening) return says(-Errno.INVAL)
    const [first] = this.queue
    // Its answer is the number of a descriptor, which the caller looks at.
    if (first) return says(0, () => got(this.queue.shift()!))
    // Only a call that could wait hears that nobody will come.
    return isPatient && this.isDeaf ? says(-Errno.INVAL) : WAIT
  }
  /** A local one keeps those who wait, and takes nobody else. One of the internet is as before its `listen`. */
  shutdown(how: Shut): Result {
    if (!this.isListening) return says(-NetErrno.NOTCONN)
    return says(0, () => {
      if (!(how & Shut.READ)) return
      if (this.isLocal) this.isDeaf = true
      else this.close()
    })
  }
  close(): void {
    this.isListening = false
    for (const end of this.queue) end.close(true)
    this.queue = []
  }
}
