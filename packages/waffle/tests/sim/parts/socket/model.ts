/**
 * What sockets of one computer do, written from what Linux says in its manual pages and does in `af_unix.c` and `tcp.c`. Each call
 * is one function here. It says what the call comes to at this moment, and changes nothing until somebody asks for that. So the
 * rules can also ask what a call that sleeps would come to now.
 */
import { Errno, PIPE_BUF, SMALL_PIPE_BYTES } from "../../../../kernel/tables/layout.ts"
import { NetErrno } from "../../../../kernel/tables/sockets.ts"
import { Queue, type Run } from "../runs.ts"

export enum Comes {
  /** It has to wait, or hears that it would have to. */
  WAITS = 0,
  /** It says this. */
  ANSWERS = 1,
  /** It moves so many bytes, and says that number. */
  MOVES = 2,
  /** Both pipes become owned now. A blocking TCP client might have to wait for admission. */
  JOINS = 3,
}
/** What a call comes to. */
export type Result =
  | { readonly comes: Comes.WAITS }
  | {
      readonly comes: Comes.JOINS
      readonly answer: number | undefined
      readonly change: () => void
    }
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
  private waitingAt: Listener | undefined
  private unreported = false
  constructor(private readonly isLocal: boolean) {}

  private stop(how: Shut): void {
    if (how & Shut.READ) this.isDeaf = true
    if (how & Shut.WRITE) this.isMute = true
  }
  private tells(): Result {
    return says(-this.error, () => (this.error = 0))
  }

  // Connecting

  /** TCP reserves the pair while the accept queue is full. Unix waits for room before taking pipes. */
  connect(listener: Listener, isPatient: boolean, hasPipes: boolean): Result {
    if (this.waitingAt) return isPatient ? WAIT : says(-NetErrno.ALREADY)
    // A reset can overtake the client between admission and its next look.
    if (this.unreported && this.stage === Stage.RESET) return this.hearsOfRefusal()
    if (this.unreported) return says(0, () => void (this.unreported = false))
    if (this.stage === Stage.CONNECTED || this.stage === Stage.RESET) return says(-NetErrno.ISCONN)
    if (this.stage === Stage.REFUSED) return this.hearsOfRefusal()
    if (!listener.isTaking) return isPatient || this.isLocal ? REFUSED : this.isRefusedLater()
    if (listener.isFull && this.isLocal) return WAIT
    if (!hasPipes) return says(-Errno.NFILE)
    const delayed = isPatient ? undefined : -NetErrno.INPROGRESS
    return {
      comes: Comes.JOINS,
      answer: listener.isFull ? delayed : 0,
      change: () => this.join(listener),
    }
  }
  admit(): void {
    this.waitingAt = undefined
    this.unreported = true
    this.peer!.stage = this.stage = Stage.CONNECTED
  }
  refuse(): void {
    this.waitingAt = undefined
    this.peer = undefined
    this.stage = Stage.REFUSED
    this.error = NetErrno.CONNREFUSED
    this.stop(Shut.BOTH)
  }
  private isRefusedLater(): Result {
    return says(-NetErrno.INPROGRESS, () => this.refuse())
  }
  private hearsOfRefusal(): Result {
    return says(-(this.error || NetErrno.CONNABORTED), () => {
      this.stage = Stage.NEW
      this.unreported = this.isOver = false
      this.error = 0
      this.isDeaf = this.isMute = false
    })
  }
  private join(listener: Listener): void {
    const child = new End(this.isLocal)
    child.peer = this
    this.peer = child
    if (listener.isFull) {
      this.waitingAt = listener
      listener.pending.push(this)
      return
    }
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
   * The last `bytes` of a write, as far as one step takes them, which is `most`. `isLater` when some of it is on its way already, and
   * `hasWaited` when it has slept. What it needs for up to `PIPE_BUF` bytes is room for all of them.
   */
  write(
    bytes: number,
    isLater: boolean,
    hasWaited: boolean,
    most: number,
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
    const count = Math.min(bytes, room, most)
    if (!isLocal && peer.hasEnded && peer.isDeaf)
      return says(count, () => {
        this.isReset(Errno.PIPE)
        peer.isReset(NetErrno.CONNRESET)
      })
    return { comes: Comes.MOVES, bytes: count, change: () => sent(count) }
  }
  /** Whether there is too little room to call a writer that sleeps. It isn't called for a few bytes. */
  isShort(bytes: number): boolean {
    const { peer } = this
    return peer !== undefined && peer.room - peer.inbox.held < Math.min(bytes, PIPE_BUF)
  }

  // The end

  shutdown(how: Shut): Result {
    const isGone = !this.isLocal && this.hasEnded && this.isOver
    if (isGone || this.stage !== Stage.CONNECTED) return says(-NetErrno.NOTCONN)
    return says(0, () => this.shut(how))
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
    if (this.waitingAt) {
      this.waitingAt.pending = this.waitingAt.pending.filter((client) => client !== this)
      this.waitingAt = undefined
      return
    }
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
  /** Clients that own a pair but whose peers are not yet in the queue. */
  pending: End[] = []
  private fill(): void {
    while (!this.isFull && this.pending.length > 0) {
      const client = this.pending.shift()!
      client.admit()
      this.queue.push(client.peer!)
    }
  }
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
      this.fill()
    })
  }
  accept(isPatient: boolean, got: (end: End) => void): Result {
    if (!this.isListening) return says(-Errno.INVAL)
    const [first] = this.queue
    // Its answer is the number of a descriptor, which the caller looks at.
    if (first)
      return says(0, () => {
        got(this.queue.shift()!)
        this.fill()
      })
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
    for (const client of this.pending) client.refuse()
    this.pending = []
    for (const end of this.queue) end.close(true)
    this.queue = []
  }
}
