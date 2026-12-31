/** Open files in messages, and the peers of sockets, counted anew from their rows. No word that only notes a count is believed. */
import { MAX_PASSED_FILES, PASSED_FILE_BASE } from "../../../kernel/tables/regions.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import { F, FILE_BASE, FileKind, I, MAX_FILES, PIPE_BASE } from "../../../kernel/tables/layout.ts"
import {
  MAX_SOCKETS,
  Network,
  NETWORK_BASE,
  PassedFile,
  Socket,
  SOCKET_BASE,
} from "../../../kernel/tables/rows.ts"
import { Domain, SocketState, SocketType } from "../../../kernel/tables/sockets.ts"
import { Core } from "../core/builds.ts"
import type { KernelTables } from "./processes.ts"

/** Rows are named by their number plus one, so 0 is none. */
const isRow = (name: number, rows: number): boolean => name > 0 && name <= rows

class Audit {
  /** How often each socket is in a message. */
  private readonly inFlight = new Int32Array(MAX_SOCKETS)
  /** The queue that each row was found in, and the rows of each socket. */
  private readonly queueOf = new Map<number, string>()
  private readonly rowsOf = new Map<number, readonly number[]>()
  /** Unix sockets that a program can get to: those that processes hold, and then what those hold. */
  private readonly reached = new Set<number>()
  private readonly words: Int32Array
  private readonly pipes: number

  constructor(
    { words, at }: KernelTables,
    private readonly refs: Int32Array,
    private readonly wrong: string[],
    private readonly core: Core,
  ) {
    this.words = words
    this.pipes = at.pipes
  }

  run(): void {
    this.checkFiles()
    this.countFiles()
    for (let socket = 0; socket < MAX_SOCKETS; socket++) this.checkQueue(socket)
    this.checkDropped()
    for (let id = 1; id <= MAX_PASSED_FILES; id++)
      if (this.passed(id, PassedFile.File) && !this.queueOf.has(id))
        this.wrong.push(`passed file ${id} is in no queue`)
    this.checkPeers()
    this.checkReach()
  }

  private passed(id: number, field: PassedFile): number {
    return this.words[PASSED_FILE_BASE + (id - 1) * PassedFile.WORDS + field]!
  }
  private socket(row: number, field: Socket): number {
    return this.words[SOCKET_BASE + row * Socket.WORDS + field]!
  }
  private file(row: number, field: F): number {
    return this.words[FILE_BASE + row * F.WORDS + field]!
  }
  private network(field: Network): number {
    return this.words[NETWORK_BASE + field]!
  }
  /** The Unix socket that an open file stands for. Only those can hold each other. */
  private unixSocket(file: number): number | undefined {
    if (file < 0 || this.file(file, F.Kind) !== Kind.SOCKET) return undefined
    const socket = this.file(file, F.Target)
    if (!isRow(socket + 1, MAX_SOCKETS)) return undefined
    return this.socket(socket, Socket.Domain) === Domain.UNIX ? socket : undefined
  }

  /** While `refs` has only what processes hold. Whoever has the file, its socket has to be there. */
  private checkFiles(): void {
    for (let file = 0; file < MAX_FILES; file++) {
      if (this.file(file, F.Kind) !== Kind.SOCKET) continue
      const target = this.file(file, F.Target)
      const fault = this.faultOfTarget(target)
      if (fault) this.wrong.push(`file ${file} names socket ${target}, ${fault}`)
      const socket = this.unixSocket(file)
      if (socket !== undefined && this.refs[file]! > 0) this.reached.add(socket)
    }
  }
  private faultOfTarget(socket: number): string | undefined {
    if (!isRow(socket + 1, MAX_SOCKETS)) return "which doesn't exist"
    const state = this.socket(socket, Socket.State)
    if (state === SocketState.FREE) return "which is free"
    return state === SocketState.GONE ? "which is closed" : undefined
  }

  private countFiles(): void {
    let [files, sockets] = [0, 0]
    for (let id = 1; id <= MAX_PASSED_FILES; id++) {
      const name = this.passed(id, PassedFile.File)
      if (name === 0) continue
      files++
      if (!isRow(name, MAX_FILES)) {
        this.wrong.push(`passed file ${id} names file ${name}`)
        continue
      }
      this.refs[name - 1]!++
      if (this.file(name - 1, F.Kind) === FileKind.Free)
        this.wrong.push(`passed file ${id} names file ${name - 1}, which is free`)
      const socket = this.unixSocket(name - 1)
      if (socket === undefined) continue
      sockets++
      this.inFlight[socket]!++
    }
    this.equal("files in messages", this.network(Network.Passed), files)
    this.equal("sockets in messages", this.network(Network.SocketsPassed), sockets)
  }
  private equal(what: string, noted: number, there: number): void {
    if (noted !== there) this.wrong.push(`${what}: ${noted} noted, ${there} there`)
  }

  /** The rows from `first` on. It ends at the first one that is wrong. */
  private chain(queue: string, first: number, last: number): number[] {
    const found: number[] = []
    for (let id = first; id !== 0; id = this.passed(id, PassedFile.Next)) {
      const fault = this.faultIn(id)
      if (fault) {
        this.wrong.push(`${queue}: passed file ${id} ${fault}`)
        return found
      }
      this.queueOf.set(id, queue)
      found.push(id)
    }
    this.equal(`${queue}, its last passed file`, last, found.at(-1) ?? 0)
    return found
  }
  private faultIn(id: number): string | undefined {
    if (!isRow(id, MAX_PASSED_FILES)) return "doesn't exist"
    const other = this.queueOf.get(id)
    if (other) return `is in ${other} already`
    return this.passed(id, PassedFile.File) === 0 ? "is free" : undefined
  }

  private checkQueue(socket: number): void {
    const state = this.socket(socket, Socket.State)
    if (state === SocketState.FREE) return
    const queue = `the queue of socket ${socket}`
    const first = this.socket(socket, Socket.FirstPassed)
    const found = this.chain(queue, first, this.socket(socket, Socket.LastPassed))
    this.equal(
      `socket ${socket} in messages`,
      this.socket(socket, Socket.InFlight),
      this.inFlight[socket]!,
    )
    if (found.length === 0) return
    this.rowsOf.set(socket, found)
    if (state === SocketState.GONE) this.wrong.push(`${queue} is there, and it is closed`)
    else this.checkPlaces(queue, this.socket(socket, Socket.In), found)
  }
  /**
   * Files belong to bytes that nobody has read. Whoever reads the first of them takes the files, so one that begins before
   * the pipe does would be delivered once more. Places count on beyond 32 bits, so only their distances mean something.
   */
  private checkPlaces(queue: string, pipe: number, found: readonly number[]): void {
    if (!isRow(pipe, this.pipes)) {
      this.wrong.push(`${queue} has files and no pipe`)
      return
    }
    const row = PIPE_BASE + (pipe - 1) * I.WORDS
    const tail = this.words[row + I.Tail]!
    const there = (this.words[row + I.Head]! - tail) | 0
    let [from, until] = [0, 0]
    for (const id of found) {
      const begins = (this.passed(id, PassedFile.From) - tail) | 0
      const ends = (this.passed(id, PassedFile.Until) - tail) | 0
      const isSameMessage = begins === from && ends === until && ends > 0
      if (!isSameMessage && (begins < until || ends <= begins || ends > there))
        this.wrong.push(
          `${queue}: passed file ${id} is at ${begins} to ${ends}, behind ${until} of ${there} bytes`,
        )
      from = begins
      until = ends
    }
  }

  /** Whoever gives the lock back has closed all of these, and has looked for sockets that only messages hold. */
  private checkDropped(): void {
    const first = this.network(Network.FirstDropped)
    const dropped = this.chain("the dropped files", first, this.network(Network.LastDropped))
    if (dropped.length > 0) this.wrong.push(`${dropped.length} dropped files are still open`)
    if (this.network(Network.SearchDue) !== 0)
      this.wrong.push("nobody has looked for sockets that only messages hold")
  }

  private checkPeers(): void {
    const peers = new Int32Array(MAX_SOCKETS)
    for (let socket = 0; socket < MAX_SOCKETS; socket++) {
      const peer = this.socket(socket, Socket.Peer)
      if (this.socket(socket, Socket.State) === SocketState.FREE || peer === 0) continue
      if (isRow(peer, MAX_SOCKETS)) peers[peer - 1]!++
      const fault = this.faultOfPeer(socket, peer)
      if (fault) this.wrong.push(`socket ${socket} has peer ${peer - 1}, ${fault}`)
    }
    for (let socket = 0; socket < MAX_SOCKETS; socket++) {
      const state = this.socket(socket, Socket.State)
      if (state === SocketState.FREE) continue
      this.checkPeerCount(socket, peers[socket]!)
      if (state === SocketState.GONE && peers[socket] === 0)
        this.wrong.push(`socket ${socket} is closed and kept for nobody`)
    }
  }
  /** The core in TypeScript never notes a peer. So a number here shows that somebody has said the wrong core. */
  private checkPeerCount(socket: number, there: number): void {
    const noted = this.socket(socket, Socket.Peers)
    if (this.core !== Core.TYPESCRIPT) return this.equal(`peers of socket ${socket}`, noted, there)
    if (noted !== 0)
      this.wrong.push(`peers of socket ${socket}: ${noted} noted, and TypeScript notes none`)
  }
  /** A closed peer is only a name. One that is there has to be the other side of this very connection. */
  private faultOfPeer(socket: number, peer: number): string | undefined {
    if (!isRow(peer, MAX_SOCKETS)) return "which doesn't exist"
    const other = peer - 1
    const [own, state] = [this.socket(socket, Socket.State), this.socket(other, Socket.State)]
    if (own === SocketState.GONE) return "though it is closed itself"
    if (own === SocketState.LISTENING) return "though it listens"
    if (own === SocketState.NEW && this.hasNothingToTell(socket)) return "though it is new"
    if (state === SocketState.FREE) return "which is free"
    if (state === SocketState.GONE) return undefined
    if (this.socket(socket, Socket.Type) !== SocketType.STREAM) return undefined
    if (this.socket(other, Socket.Peer) !== socket + 1) return "which has another one"
    const isJoined =
      this.isSamePipe(socket, Socket.In, other, Socket.Out) &&
      this.isSamePipe(socket, Socket.Out, other, Socket.In)
    return isJoined ? undefined : "and they have different pipes"
  }
  /** After a `connect` that failed, the peer may stay until a call has taken the error. */
  private hasNothingToTell(socket: number): boolean {
    return this.socket(socket, Socket.Error) === 0 && this.socket(socket, Socket.Connectors) === 0
  }
  /** `shutdown` lets one side go of a pipe before the other. */
  private isSamePipe(one: number, end: Socket, other: number, otherEnd: Socket): boolean {
    const [pipe, there] = [this.socket(one, end), this.socket(other, otherEnd)]
    return pipe === there || pipe === 0 || there === 0
  }

  /** A queue that no program can get to any more keeps its files open for ever. */
  private checkReach(): void {
    const { reached } = this
    if (this.rowsOf.size === 0) return
    // What is added meanwhile has its turn too.
    for (const socket of reached) this.heldBy(socket).forEach((held) => reached.add(held))
    for (const socket of this.rowsOf.keys())
      if (!reached.has(socket))
        this.wrong.push(`socket ${socket} has files, and only messages hold it`)
  }
  /** Sockets in its queue, and connections that wait until it accepts them. */
  private heldBy(socket: number): Set<number> {
    const held = new Set<number>()
    for (const id of this.rowsOf.get(socket) ?? []) {
      const other = this.unixSocket(this.passed(id, PassedFile.File) - 1)
      if (other !== undefined) held.add(other)
    }
    if (this.socket(socket, Socket.State) !== SocketState.LISTENING) return held
    let waiting = this.socket(socket, Socket.First)
    while (isRow(waiting, MAX_SOCKETS) && !held.has(waiting - 1)) {
      held.add(waiting - 1)
      waiting = this.socket(waiting - 1, Socket.Next)
    }
    return held
  }
}

/** Adds what messages hold to `refs`, which has what processes hold already. `core` has made these tables. */
export const auditPassedFiles = (
  tables: KernelTables,
  refs: Int32Array,
  wrong: string[],
  core: Core,
): void => new Audit(tables, refs, wrong, core).run()
