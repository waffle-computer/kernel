/** Servers and clients at one listener, each in a Worker of its own, and the page, which ends the process of everybody who is lost. */
import { Undertaker } from "../../../../kernel/page/burial.ts"
import { BLOCK_BYTES, Errno, P, ProcState } from "../../../../kernel/tables/layout.ts"
import { KernelRows as K, ModuleRows as M } from "../../../kernel/core.ts"
import { MAX_SOCKETS } from "../../../../kernel/tables/rows.ts"
import { NetErrno } from "../../../../kernel/tables/sockets.ts"
import { rest } from "../../lock/rest.ts"
import { Seen } from "../../lock/watch.ts"
import { SocketProgram, SocketScene } from "../../rust/socket-calls.ts"
import type { Context, Subject } from "../../threads.ts"
import { Called } from "../calls.ts"
import { type Host, hostOf } from "../host.ts"
import { nameOf } from "../names.ts"
import { LETTERS } from "../runs.ts"
import { setWorkerOf } from "../scene.ts"
import {
  AT,
  formatTables,
  PAGES_WORKER,
  processWord,
  TABLES_BYTES,
  tablesFor,
  tablesForPage,
  usedRows,
  wordsOf,
} from "../tables.ts"
import {
  clientOf,
  Do,
  letterOf,
  MOST_CONNECTIONS,
  N,
  pageOf,
  Saw,
  type Server,
  type Side,
  slotOf,
  type SocketPlan,
} from "./plan.ts"
import { check } from "./rules.ts"
import { SocketWatch } from "./watch.ts"

type Run = Context<SocketPlan>
/** Whoever has heard that nothing goes now comes back after so long, and gives up after so many times. */
const LOOK_MS = 0.5
const MOST_TRIES = 12
/** Longer than all that anybody does here. */
const LONG_MS = 1000
/** More than any reader can get from a connection that works. */
const MOST_RUNS = 100

const isTurnedAway = (answer: number): boolean => answer === -Errno.AGAIN

/** One process, with one connection at a time. */
class Program {
  private readonly calls: SocketProgram
  private readonly host: Host
  /** How many bytes it has written, over all its connections. */
  private written = 0
  /** Its descriptor of the listener. */
  private readonly listener = 0
  constructor(private readonly run: Run) {
    const { kernel } = tablesFor(run)
    this.calls = new SocketProgram(kernel, slotOf(run.me))
    this.host = hostOf(kernel)
  }
  serve({ listens, sides, shuts }: Server): void {
    const { calls, listener } = this
    const { note } = this.run
    if (listens !== undefined) {
      note(N.LISTENS, listens)
      note(N.LISTENING, calls.listen(listener, listens))
    }
    for (const side of sides) this.accept(side)
    if (shuts !== undefined) {
      note(N.STOPS, shuts)
      note(N.STOPPED, calls.shutdown(listener, shuts))
    }
    note(N.LEAVES)
    note(N.LEFT, this.host.close(slotOf(this.run.me), listener))
  }
  private accept(side: Side): void {
    const { note } = this.run
    const fd = this.trying(() => {
      note(N.ACCEPTS, Number(side.tries))
      const answer = this.calls.accept(this.listener, side.tries)
      note(N.ACCEPTED, answer)
      return answer
    })
    if (fd >= 0) this.talk(fd, side)
  }
  connect(side: Side): void {
    const { calls } = this
    const { note, plan } = this.run
    note(N.MAKES, Number(side.tries))
    const fd = calls.socket(plan.isLocal, side.tries)
    note(N.MADE, fd)
    if (fd < 0) return
    const reach = (): number => {
      note(N.CONNECTS)
      const answer = calls.connect(fd, plan.isLocal)
      note(N.CONNECTED, answer)
      return answer
    }
    let answer = this.trying(reach)
    if (answer === -NetErrno.INPROGRESS) answer = reach()
    // The socket is as new, and somebody else may listen by now.
    if (answer === -NetErrno.CONNREFUSED) answer = this.trying(reach)
    if (answer === 0) this.talk(fd, side)
    else this.close(fd)
  }
  /** Until it isn't turned away any more, or gives up. */
  private trying(call: () => number): number {
    for (let time = 1; ; time++) {
      const answer = call()
      if (!isTurnedAway(answer) || time === MOST_TRIES) return answer
      rest(LOOK_MS)
    }
  }
  private talk(fd: number, { steps }: Side): void {
    for (const [does, much] of steps) this.make(fd, does, much)
    this.close(fd)
  }
  private make(fd: number, does: Do, much: number): void {
    const { note } = this.run
    switch (does) {
      case Do.WRITE:
        return this.write(fd, much)
      case Do.READ:
        return void this.read(fd, much)
      case Do.DRAIN:
        while (this.read(fd, much)) {}
        return
      case Do.SHUT:
        note(N.SHUTS, much)
        note(N.SHUT, this.calls.shutdown(fd, much))
        return
      case Do.REST:
        rest(much)
    }
  }
  private close(fd: number): void {
    const { me, note } = this.run
    note(N.CLOSES)
    note(N.CLOSED, this.host.close(slotOf(me), fd))
  }
  /** Until all is written, or an error comes. Whoever is turned away for too long leaves the rest out. */
  private write(fd: number, size: number): void {
    const { calls } = this
    const { me, note } = this.run
    const first = this.written
    const all = Uint8Array.from({ length: size }, (_, i) => letterOf(me, first + i))
    this.written += size
    let [bytes, sent] = [all, 0]
    const step = (): number => {
      note(N.WRITES, bytes.length - sent, bytes.length, first + size - bytes.length + sent)
      const wrote = calls.write(fd, bytes, sent)
      note(N.WROTE, wrote)
      if (!isTurnedAway(wrote)) return wrote
      calls.endWrite()
      // The program hears how much went in, and makes a new call for the rest.
      ;[bytes, sent] = [bytes.subarray(sent), 0]
      return wrote
    }
    while (sent < bytes.length) {
      const wrote = this.trying(step)
      if (wrote <= 0) break
      sent += wrote
    }
    calls.endWrite()
  }
  /** False when there is nothing more to read. */
  private read(fd: number, size: number): boolean {
    const { note } = this.run
    const into = new Uint8Array(size)
    let more = false
    this.trying(() => {
      note(N.READS, size)
      return this.calls.read(fd, into, (count) => {
        note(N.GOT, count)
        more = count > 0 && this.tell(into.subarray(0, count))
      })
    })
    return more
  }
  /** Says for all bytes who wrote them, and where they no longer count on. False when they can't be what somebody wrote. */
  private tell(bytes: Uint8Array): boolean {
    let [from, runs] = [0, 0]
    for (let at = 1; at <= bytes.length && runs < MOST_RUNS; at++) {
      const [first, now] = [bytes[from]!, bytes[at]]
      const writer = Math.floor(first / LETTERS)
      if (now === letterOf(writer, (first % LETTERS) + at - from)) continue
      this.run.note(N.RUN, writer, first % LETTERS, at - from)
      from = at
      runs++
    }
    return runs < MOST_RUNS
  }
  end(): void {
    const { me, note } = this.run
    note(N.ENDS)
    this.host.end(slotOf(me), 0)
    note(N.GONE)
  }
}
function act(run: Run): void {
  const { me, plan } = run
  const program = new Program(run)
  const server = plan.servers[me]
  if (server) program.serve(server)
  else for (const side of plan.clients[me - clientOf(plan, 0)]!) program.connect(side)
  program.end()
}

/** It doesn't wait for one burial before it begins another, because each of the lost ones may have the lock. */
async function watchOver(run: Run): Promise<void> {
  const { plan, note, terminate, gone, isGone, beMainThread } = run
  beMainThread()
  const { kernel, files } = tablesForPage(run)
  const undertaker = new Undertaker(kernel, files)
  const bury = async (actor: number): Promise<void> => {
    await undertaker.find({ number: actor, gone: gone(actor) })
    note(N.BURIED, actor)
  }
  const { ends } = plan
  const lost = ends === undefined ? undefined : bury(ends)
  await new Promise((resolve) => void setTimeout(resolve, LONG_MS))
  note(N.FINISH)
  const actors = Array.from({ length: pageOf(plan) }, (_, actor) => actor)
  const isLeft = (actor: number): boolean =>
    processWord(kernel, slotOf(actor), P.State) === (ProcState.Running as number)
  await Promise.all(
    actors.filter(isLeft).map((actor) => {
      const burial = actor === ends ? lost : bury(actor)
      terminate(actor)
      return burial
    }),
  )
  // Its process may be over while the page still has something to do for it. It may also have come to its end alive.
  if (ends !== undefined && isGone(ends)) await lost
}

/** The shell keeps both ends of each. */
const pipesOfShell = ({ connections }: SocketPlan): number => 2 * (MOST_CONNECTIONS - connections)
export const subject: Subject<SocketPlan> = {
  sizes: [TABLES_BYTES],
  /** As a shell does it: a listener, a child for each server, and then it lets go of that. Clients come after it. */
  setUp([memory], plan, alone) {
    if (!alone) throw new Error("only the core in Rust is told of sockets here")
    formatTables(memory!)
    const scene = new SocketScene(PAGES_WORKER, alone)
    const shell = scene.host()
    if (plan.free < AT.blocks) scene.reserve(shell, (AT.blocks - plan.free) * BLOCK_BYTES)
    const listener = scene.listener(shell, plan.isLocal, plan.backlog)
    if (plan.listenerTries) scene.neverWaits(shell, listener)
    const begin = (actor: number): void => setWorkerOf(memory!, scene.fork(shell), actor)
    for (const actor of plan.servers.keys()) begin(actor)
    scene.close(shell, listener)
    for (const client of plan.clients.keys()) begin(clientOf(plan, client))
    for (let i = 0; i < pipesOfShell(plan); i++) scene.pipe(shell)
  },
  act: (run) => (run.me === pageOf(run.plan) ? watchOver(run) : act(run)),
  watch: (watching) => new SocketWatch(watching),
  check(rules, { plan, memories: [memory], notes }) {
    const { words } = wordsOf(memory!)
    const left = {
      sockets: usedRows(words, M.SOCKET_BASE, MAX_SOCKETS, M.Socket.WORDS, M.Socket.State),
      files:
        usedRows(words, K.FILE_BASE, K.MAX_FILES, K.F.WORDS, K.F.Kind) - 2 * pipesOfShell(plan),
      pipes: usedRows(words, K.PIPE_BASE, AT.pipes, K.I.WORDS, K.I.State) - pipesOfShell(plan),
      blocks: usedRows(words, K.BLOCK_BASE, AT.blocks, 1, 0) - (AT.blocks - plan.free),
      closing: usedRows(words, K.PROC_BASE, AT.processes, P.WORDS, P.Closing),
    }
    check(rules, notes, plan, memory!, left)
  },
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
