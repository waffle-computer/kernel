/**
 * What becomes of open files once only messages have them: sockets that wait in each other's queues, whatever took the last
 * descriptor away, and wherever the Worker stopped that was closing them.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import {
  abandonCall,
  Fate,
  repair,
  type Stop,
  tryAll,
} from "../../../../../lab/combined/core/stops.ts"
import { Message } from "../../../kernel/abi/socket-wire.ts"
import { DupFlag } from "../../../kernel/abi/file-calls.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { areaOf } from "../../../kernel/core/tables.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import {
  BLOCK_BYTES,
  Errno,
  F,
  FileKind,
  M,
  MAX_FILES,
  MEMORY_BASE,
  P,
  PAGE_OWNER,
  THREAD_OVER,
} from "../../../kernel/tables/layout.ts"
import { Network, NETWORK_BASE } from "../../../kernel/tables/rows.ts"
import { Domain } from "../../../kernel/tables/sockets.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { PtyFlag } from "../../../kernel/tables/termios.ts"
import type { Kernel, RustCore } from "../core.ts"
import { copyOf, restore, tablesOf } from "../compared-tables.ts"
import { giveMemory } from "../given-memory.ts"
import { countsOf } from "../audit/counts.ts"
import { GONE, newWorker, OTHER, WORKER, type World } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { eventsOf } from "./eventful.ts"
import { EventProgram } from "./eventful-program.ts"
import { Channel } from "./file-channel.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, onWaits, runCases } from "./findings.ts"
import { addKind, mountOutside, openInFolder } from "./outside.ts"
import { Asleep, BUFFER, Program } from "./program.ts"
import { childOf, secondThread } from "./relatives.ts"
import { capacity } from "./socket-pollers.ts"
import { unix } from "./socket-steps.ts"
import { chooseCore } from "./version.ts"
import "./with-terminals.ts"

const HERE = unix("\0circle")
const THERE = unix("\0other")
const FILE = "/open/a"
const BYTE = 0x29
/** The host knows a file of its own by this. */
const TICKET = 41
/** The first descriptor of a case that begins with a ring. */
const LEADS_IN = 0

/** The process that ends. */
const child = { slot: 0 }

const network = ({ words }: Kernel, field: number): number => words[NETWORK_BASE + field]!
const start = (f: Findings): Channel => new Channel(f, new Hand(false))
const refs = (c: Channel, fd: number): number => c.h.row(fd, F.Refs)

/**
 * So many sockets, each in a message to the one before, and the first in one to the last. Only the first keeps a descriptor. `extra`
 * goes to the last too.
 */
function ring(c: Channel, size: number, ...extra: readonly number[]): number {
  let [send, last] = c.pair()
  const first = last
  for (let i = 1; i < size; i++) {
    const [nextSend, next] = c.pair()
    c.f.equal("link", c.sendFiles(send, [next]), 0)
    c.close(send)
    if (last !== first) c.close(last)
    ;[send, last] = [nextSend, next]
  }
  c.f.equal("last link", c.sendFiles(send, [first, ...extra]), 0)
  c.close(send)
  if (last !== first) c.close(last)
  return first
}
/** Connections that wait until there is no room for one more, each with `file` in its queue. */
function fullListener(c: Channel, file: number): { listener: number; count: number } {
  // The listener has a row of its own.
  const count = capacity(c) - 1
  const listener = c.listener(HERE, count)
  for (let i = 0; i < count; i++) {
    const client = c.socket(Domain.UNIX)
    c.f.equal("connect", c.connect(client, HERE), 0)
    c.f.equal("send", c.sendFiles(client, [file]), 0)
  }
  return { listener, count }
}
/** For the start of an interrupted case, where `tryAll` has a file open that `checkCounts` would not know. */
function queued({ f, h }: Channel, files: number): void {
  f.equal("files in messages", network(h.world.kernel, Network.Passed), files)
}
function nothingLeft(c: Channel): void {
  c.checkCounts(0, 0)
  c.f.equal("sockets", c.socketCount(), 0)
  c.f.equal("pipes", countsOf(c.h.world.kernel).pipes, 0)
}

/** Every word of both masks, for each Worker and the page: what earlier searches or a lost Worker may have left there. */
function dirtyMasks({ kernel }: World): void {
  const core = kernel.core as RustCore
  const { at } = core.around
  const bytes = AREA.SOCKET_MASK_WORDS * Int32Array.BYTES_PER_ELEMENT
  for (const owner of [WORKER, OTHER, PAGE_OWNER]) {
    const area = areaOf(core.modules, at, owner)
    for (const mask of [AREA.REACHED, AREA.PENDING]) area.fill(0xff, mask, mask + bytes)
  }
}

/** What each stop of these cases has to leave, whichever change was the last. */
function isFinished({ kernel }: Pick<World, "kernel">): string[] {
  const wrong: string[] = []
  if (network(kernel, Network.FirstDropped) || network(kernel, Network.LastDropped))
    wrong.push("files are still to be closed")
  if (network(kernel, Network.SearchDue)) wrong.push("a search is still due")
  for (let slot = 0; slot < kernel.at.processes; slot++)
    if (kernel.proc(slot, P.Closing)) wrong.push(`process ${slot} is still closing a file`)
  for (let file = 0; file < MAX_FILES; file++) {
    const isOpen = kernel.fileWord(file, F.Kind) !== FileKind.Free
    if (isOpen && kernel.fileWord(file, F.Refs) === 0) wrong.push(`nobody has file ${file}`)
  }
  return wrong
}
/** Either the call has not begun to count, or everything is closed. */
function allOrNothing(files: number): (world: World) => string[] {
  return ({ kernel, tasks }) => {
    const isHeld = kernel.file(tasks[0]!.slot, LEADS_IN) >= 0
    const passed = network(kernel, Network.Passed)
    const wanted = isHeld ? files : 0
    const wrong = isFinished({ kernel })
    if (passed !== wanted) wrong.push(`${passed} files in messages, not ${wanted}`)
    return wrong
  }
}
function stops(f: Findings, name: string, stop: Stop, look: (world: World) => string[]): void {
  for (const fate of Object.values(Fate)) {
    const tried = tryAll(name, { ...stop, several: true }, false, fate, look)
    f.isTrue(`${name}, ${fate}: no stop changed anything`, tried.steps > tried.old)
    f.equal(`${name}, ${fate}`, tried.bad.slice(0, 3).join("\n"), "")
  }
}
function watch(c: Channel, fd: number): void {
  eventsOf(c.h.world)
  const events = new EventProgram(c.h)
  const epoll = events.epoll()
  if (epoll === undefined || epoll < 0) throw new Error(`epoll: ${epoll}`)
  c.f.equal("watch", events.watch(epoll, fd), 0)
}

const RING = 3
/** The ring gets the first descriptor, where something else was. */
function leadIn(c: Channel, first: number): void {
  c.f.equal("the first descriptor", c.program.dup(first, LEADS_IN, DupFlag.EXACT), LEADS_IN)
  c.close(first)
}
/** A ring whose last message also has a socket that an `epoll` watches, so that closing it takes several changes, and a file. */
function watchedRing(f: Findings): (h: Hand) => void {
  return (h) => {
    const c = new Channel(f, h)
    f.equal("kept for the ring", h.open("/etc"), LEADS_IN)
    const file = h.open(FILE)
    const [, watched] = c.pair()
    watch(c, watched)
    leadIn(c, ring(c, RING, watched, file))
    c.close(watched)
    c.close(file)
    queued(c, RING + 2)
  }
}

const cases: Cases = {
  "a ring stays while one descriptor outside leads to it, and goes with that"(f) {
    for (const size of [1, 2, RING]) {
      const c = start(f)
      const file = c.h.open(FILE)
      const first = ring(c, size, file)
      c.checkCounts(size + 1, size)
      f.equal("the file in the last message", refs(c, file), 2)
      f.equal("the first is outside and in a message", refs(c, first), 2)
      // The other end of each pair is closed, and its row stays while this one names it.
      f.equal("all are there", c.socketCount(), 2 * size)
      c.close(first)
      f.equal("the file after it", refs(c, file), 1)
      nothingLeft(c)
    }
  },
  "as many sockets as there can be in one ring are closed at once"(f) {
    const c = start(f)
    const size = capacity(c)
    const first = ring(c, size)
    c.checkCounts(size, size)
    c.close(first)
    nothingLeft(c)
  },
  "whoever takes the next socket out of a ring keeps the rest of it"(f) {
    const c = start(f)
    const first = ring(c, RING)
    const next = c.one(first)
    c.close(first)
    // The first one waits in the last, which waits in the second.
    c.checkCounts(RING - 1, RING - 1)
    const third = c.one(next)
    c.close(next)
    const back = c.one(third)
    c.close(third)
    c.checkCounts(0, 0)
    f.equal("what came round is the first", c.receive(back, 1), 0)
    f.equal("and nobody writes to it", c.told, 0)
    c.close(back)
    nothingLeft(c)
  },
  "a lost ring lets go of a socket that a live queue has too"(f) {
    const c = start(f)
    const [send, shared] = c.pair()
    const [liveSend, live] = c.pair()
    f.equal("into the live queue", c.sendFiles(liveSend, [shared]), 0)
    const first = ring(c, RING, shared)
    c.close(shared)
    c.checkCounts(RING + 2, RING + 2)
    c.close(first)
    c.checkCounts(1, 1)
    c.f.equal("write to it", c.send(send, BYTE, 1), 0)
    const got = c.one(live)
    c.receives(got, BYTE, 1)
    c.checkCounts(0, 0)
  },
  "both masks may be full of ones before a search"(f) {
    const c = start(f)
    // Live sockets on both sides of the ring's, in the same words of the masks.
    const [send, live] = c.pair()
    const [inQueue] = c.pair()
    f.equal("a live queue", c.sendFiles(send, [inQueue]), 0)
    const first = ring(c, RING)
    c.pair()
    const before = c.socketCount()
    dirtyMasks(c.h.world)
    c.close(first)
    c.checkCounts(1, 1)
    f.equal("the ring is gone, and nothing else", c.socketCount(), before - 2 * RING)
    dirtyMasks(c.h.world)
    f.equal("one more search", c.sendFiles(send, [live]), 0)
    c.close(live)
    c.checkCounts(0, 0)
  },
  "waiting connections of two listeners that only have each other"(f) {
    const c = start(f)
    const [one, other] = [c.listener(HERE), c.listener(THERE)]
    const clients = [HERE, THERE].map((name) => {
      const client = c.socket(Domain.UNIX)
      f.equal("connect", c.connect(client, name), 0)
      return client
    })
    const file = c.h.open(FILE)
    f.equal("the second to the first", c.sendFiles(clients[0]!, [other, file]), 0)
    f.equal("the first to the second", c.sendFiles(clients[1]!, [one]), 0)
    c.close(one)
    c.checkCounts(3, 2)
    c.close(other)
    c.checkCounts(0, 0)
    f.equal("the file", refs(c, file), 1)
    for (const client of clients) {
      f.equal("nobody is there", c.send(client, BYTE, 1, Message.NOSIGNAL), Errno.PIPE)
      c.close(client)
    }
    nothingLeft(c)
    c.close(c.listener(HERE))
  },
  "a listener closes with as many waiting connections as there can be, and a file in each"(f) {
    const c = start(f)
    const file = c.h.open(FILE)
    const { listener, count } = fullListener(c, file)
    c.checkCounts(count, 0)
    f.equal("a descriptor and the messages", refs(c, file), count + 1)
    c.close(listener)
    c.checkCounts(0, 0)
    f.equal("only the descriptor", refs(c, file), 1)
  },
  "one of several descriptors takes nothing along"(f) {
    const c = start(f)
    const first = ring(c, RING)
    const second = c.program.dup(first, 0)!
    c.close(first)
    c.checkCounts(RING, RING)
    const file = c.h.open(FILE)
    f.equal("dup2 onto a copy", c.program.dup(second, file, DupFlag.EXACT), file)
    c.close(second)
    c.checkCounts(RING, RING)
    f.equal("a copy and a message", refs(c, file), 2)
    const [end] = c.pair()
    f.equal("dup2 onto the last", c.program.dup(end, file, DupFlag.EXACT), file)
    c.checkCounts(0, 0)
  },
  async "exit and the loss of a Worker close a ring that two processes had"(f) {
    for (const how of ["exit", "condemn", "lost"] as const) {
      const c = start(f)
      const { kernel } = c.h.world
      const first = ring(c, RING)
      const child = childOf(c.h, c.h.task, GONE)
      c.close(first)
      f.equal(
        `${how}: a message and the child`,
        kernel.fileWord(kernel.file(child.slot, first), F.Refs),
        2,
      )
      c.checkCounts(RING, RING)
      if (how === "exit") c.h.world.processes.end(child.slot, 0)
      if (how === "condemn") kernel.condemn(GONE)
      if (how !== "lost") nothingLeft(c)
      if (how !== "exit") await kernel.recover(GONE)
      nothingLeft(c)
    }
  },
  "a thread that waits in a call keeps the ring of its socket until the call or the thread is over"(
    f,
  ) {
    for (const how of ["the call", "the thread"] as const) {
      const c = start(f)
      const { kernel } = c.h.world
      const task = secondThread(c.h)
      const writer = new Channel(f, c.h, task)
      const [reader, first] = c.pair()
      const [send, second] = c.pair()
      f.equal("the second to the first", c.sendFiles(reader, [second]), 0)
      f.equal("the first to the second", c.sendFiles(send, [first]), 0)
      c.close(send)
      c.close(second)
      const waits = onWaits(writer.program, () => {
        const file = kernel.file(c.h.task.slot, first)
        c.close(first)
        f.equal("the thread keeps the socket", kernel.proc(task.slot, P.Uses), file + 1)
        // Another ring is lost meanwhile, so a search comes by.
        c.close(ring(c, RING))
        c.checkCounts(2, 2)
        f.equal("both are there, with the rows of their peers", c.socketCount(), 4)
        if (how === "the thread") throw new Asleep("it never goes on")
        c.receives(reader, BYTE, BLOCK_BYTES)
      })
      // One byte more than there is room for.
      const sent = writer.send(first, BYTE, BLOCK_BYTES + 1)
      f.equal(`${how}: what the write says`, sent, how === "the call" ? 0 : undefined)
      f.equal(`${how}: waits`, waits(), 1)
      if (how === "the thread") c.h.world.processes.end(task.slot, THREAD_OVER)
      c.checkCounts(0, 0)
      f.equal(`${how}: the reader, and the row of its peer`, c.socketCount(), 2)
      c.close(reader)
      nothingLeft(c)
    }
  },
  "a terminal in a ring hangs up as with its last close"(f) {
    const hangsUp = (inRing: boolean): string => {
      const c = start(f)
      const [master, slave] = c.program.terminal(PtyFlag.NOCTTY)
      const first = ring(c, RING, ...(inRing ? [master] : []))
      if (inRing) c.close(master)
      f.equal("the slave waits", c.program.readText(slave, 1), "waits")
      c.close(first)
      if (!inRing) c.close(master)
      c.checkCounts(0, 0)
      return c.program.readText(slave, 1)
    }
    const heard = hangsUp(true)
    f.equal("what the slave hears", heard, hangsUp(false))
    f.isTrue("the slave still waits", heard !== "waits")
  },
  "a deleted file in a ring gives its pages back"(f) {
    const c = start(f)
    const path = "/open/deleted"
    const file = c.h.open(path, { flags: Open.CREAT, write: true })
    c.program.fill(BYTE, 1)
    c.program.list([BUFFER, 1])
    f.equal("write", c.program.write(file), 0)
    const first = ring(c, RING, file)
    c.close(file)
    c.h.unlink(path)
    // `checkCounts` looks for files that nobody has freed.
    c.close(first)
    nothingLeft(c)
  },
  "the host hears once of a file in a folder that a ring had, and close says nothing of its error"(
    f,
  ) {
    const c = start(f)
    const { world } = c.h
    const heard: number[] = []
    addKind(world.kernel)
    world.kernel.onClosedInFolder = (ticket) => {
      heard.push(ticket)
      f.equal("the lock while the host hears", world.kernel.mutex.holder, 0)
      return -Errno.IO
    }
    const folder = c.h.open("/etc")
    openInFolder(world, mountOutside(world), { fd: folder + 1, ticket: TICKET })
    const first = ring(c, RING, folder + 1)
    f.equal("a copy is in the ring", c.program.close(folder + 1), 0)
    f.equal("not yet", heard.length, 0)
    f.equal("close of the socket", c.program.close(first), 0)
    f.equal("heard", heard.join(), String(TICKET))
    c.checkCounts(0, 0)
  },
}

const memoryTorn = ({ kernel }: World, slot: number): number =>
  Atomics.load(kernel.words, MEMORY_BASE + kernel.memoryOf(slot) * M.WORDS + M.Torn)

/** A Worker whose calls are cut off wherever `isHere` holds. */
class CutOff {
  readonly world: World
  isHere: () => boolean = () => false
  private readonly error = new Error("cut off")
  constructor({ kernel, at, tasks }: World) {
    this.world = newWorker(kernel.memory, at, WORKER, tasks, () => {
      if (this.isHere()) throw this.error
    })
  }
  get hasLock(): boolean {
    return this.world.lockHolder === WORKER + 1
  }
  /** Whether that happened in `act`. */
  during(act: () => void): boolean {
    return endsIn(this.error, act)
  }
}
/** What a close still has to do between two of its changes. */
const LEFT: Readonly<Record<string, (world: World) => boolean>> = {
  "a descriptor": ({ kernel, tasks }) => kernel.proc(tasks[0]!.slot, P.Closing) !== 0,
  "files from messages": ({ kernel }) => network(kernel, Network.FirstDropped) !== 0,
}
/** Closes the watched ring in a Worker that is cut off there, with the lock, and doesn't clean up. */
function leaveHalfClosed(f: Findings, h: Hand, isLeft: (world: World) => boolean): void {
  const { world } = h
  watchedRing(f)(h)
  const cut = new CutOff(world)
  cut.isHere = () => cut.hasLock && cut.world.store[Head.UNDO] === 0 && isLeft(cut.world)
  const { program } = new Channel(f, h.with(cut.world))
  f.isTrue(
    "the close was not cut off",
    cut.during(() => program.close(LEADS_IN)),
  )
  f.isTrue("the lock is with it", cut.hasLock)
  h.with(world)
}

/** Only the build that stops before each store has these. */
const interrupted: Cases = {
  "close stops anywhere while it empties a watched ring": (f) =>
    stops(
      f,
      "close",
      { prepare: watchedRing(f), call: (h) => new Channel(f, h).close(LEADS_IN) },
      allOrNothing(RING + 2),
    ),
  "dup2 stops anywhere while it empties a watched ring": (f) =>
    stops(
      f,
      "dup2",
      {
        prepare: (h) => {
          watchedRing(f)(h)
          f.equal("what comes in its place", h.open(FILE), LEADS_IN + 1)
        },
        call: (h) => {
          const got = new Channel(f, h).program.dup(LEADS_IN + 1, LEADS_IN, DupFlag.EXACT)
          f.equal("dup2", got, LEADS_IN)
        },
      },
      ({ kernel, tasks }) => {
        const passed = network(kernel, Network.Passed)
        const file = kernel.file(tasks[0]!.slot, LEADS_IN)
        const isSocket = kernel.fileWord(file, F.Kind) === Kind.SOCKET
        const wrong = isFinished({ kernel })
        if (passed !== (isSocket ? RING + 2 : 0)) wrong.push(`${passed} files are in messages`)
        return wrong
      },
    ),
  "a search stops anywhere, and the next Worker has ones in both masks": (f) =>
    stops(
      f,
      "search",
      {
        prepare: (h) => {
          const c = new Channel(f, h)
          h.open("/etc")
          const [send] = c.pair()
          const [inQueue] = c.pair()
          f.equal("a live queue", c.sendFiles(send, [inQueue]), 0)
          leadIn(c, ring(c, RING))
        },
        call: (h) => {
          dirtyMasks(h.world)
          new Channel(f, h).close(LEADS_IN)
        },
      },
      ({ kernel, tasks }) => {
        const isHeld = kernel.file(tasks[0]!.slot, LEADS_IN) >= 0
        const passed = network(kernel, Network.Passed)
        const wrong = isFinished({ kernel })
        if (passed !== (isHeld ? RING + 1 : 1)) wrong.push(`${passed} files are in messages`)
        return wrong
      },
    ),
  "a listener stops anywhere while its waiting connections close": (f) =>
    stops(
      f,
      "listener",
      {
        prepare: (h) => {
          const c = new Channel(f, h)
          const listener = c.listener(HERE, RING)
          f.equal("the first descriptor", listener, LEADS_IN)
          const [, watched] = c.pair()
          watch(c, watched)
          for (let i = 0; i < RING; i++) {
            const client = c.socket(Domain.UNIX)
            f.equal("connect", c.connect(client, HERE), 0)
            f.equal("send", c.sendFiles(client, [watched, listener]), 0)
          }
          c.close(watched)
          queued(c, 2 * RING)
        },
        call: (h) => new Channel(f, h).close(LEADS_IN),
      },
      allOrNothing(2 * RING),
    ),
  "exit stops anywhere, and what it was closing is closed": (f) =>
    stops(
      f,
      "exit",
      {
        prepare: (h) => {
          watchedRing(f)(h)
          child.slot = childOf(h, h.task).slot
          new Channel(f, h).close(LEADS_IN)
        },
        call: (h) => h.world.processes.end(child.slot, 0),
      },
      isFinished,
    ),
  "whoever takes the lock over and finishes a close may be cut off as well"(f) {
    for (const [what, isLeft] of Object.entries(LEFT))
      stops(
        f,
        `take over ${what}`,
        {
          worker: GONE,
          prepare: (h) => leaveHalfClosed(f, h, isLeft),
          call({ world }) {
            try {
              repair.with(world, WORKER)
            } catch (error) {
              // It had not begun yet. One that goes on begins once more.
              if (world.lockHolder === WORKER + 1) repair.with(world, WORKER)
              throw error
            }
          },
          finish: (judge) => repair.with(judge, WORKER),
        },
        allOrNothing(RING + 2),
      )
  },
  "the next call finishes a close when the clean-up after it was cut off too"(f) {
    for (const [what, isLeft] of Object.entries(LEFT)) {
      const h = new Hand(false)
      const { world } = h
      // Of a process that was closing nothing: the other one would finish that by itself.
      const [, neighbour] = world.tasks
      const file = h.as(1).open(FILE)
      h.as(0)
      leaveHalfClosed(f, h, isLeft)
      const live = tablesOf(world)
      const before = copyOf(live)
      let kept = 0
      for (let at = 0; f.wrong.length === 0; at++) {
        restore(live, before)
        const cut = new CutOff(world)
        let left = at
        cut.isHere = () => left-- <= 0
        const isCut = cut.during(() => abandonCall(cut.world))
        cut.isHere = () => false
        if (!isCut) break
        if (!cut.hasLock) continue
        kept++
        const next = new Program(h.with(cut.world))
        next.by = neighbour
        f.equal("the next call", next.dup(file, file), file + 1)
        h.with(world)
        const wrong = isFinished(world)
        f.equal(`${what}, clean-up cut off at step ${at}`, wrong.join("; "), "")
        f.equal("files in messages", network(world.kernel, Network.Passed), 0)
        f.isWhole(h)
      }
      f.isTrue(`${what}: the lock was never kept`, kept > 0)
    }
  },
  /** The files wake others when they close, and `bury` may come much later. */
  "a lost Worker's memories are torn before what it was closing wakes anybody"(f) {
    let steps = 0
    for (let at = 0; ; at++) {
      const h = new Hand(false)
      const { kernel, at: tables, tasks } = h.world
      watchedRing(f)(h)
      giveMemory(kernel, h.task.slot, 1)
      f.equal("whole before", memoryTorn(h.world, h.task.slot), 0)
      let left = at
      const stopped = new Error("stopped")
      const doomed = newWorker(kernel.memory, tables, WORKER, tasks, () => {
        if (left-- <= 0) throw stopped
      })
      const program = new Channel(f, h.with(doomed)).program
      left = at
      if (!endsIn(stopped, () => program.close(LEADS_IN))) break
      const judge = newWorker(kernel.memory, tables, OTHER, tasks)
      if (judge.lockHolder !== WORKER + 1) continue
      steps++
      repair.with(judge, WORKER)
      f.equal(`torn after step ${at}`, memoryTorn(judge, h.task.slot), 1)
      f.equal(`finished after step ${at}`, isFinished(judge).join(), "")
      if (f.wrong.length > 0) return
    }
    f.isTrue("it never had the lock", steps > 0)
  },
}
function endsIn(stopped: Error, act: () => void): boolean {
  try {
    act()
    return false
  } catch (error) {
    if (error !== stopped) throw error
    return true
  }
}

const chosen = coreNamed(process.env.LAB_CORE)
await chooseCore(chosen, coreFile)
await runCases(chosen === Core.CHECKED ? { ...cases, ...interrupted } : cases, () => false)
