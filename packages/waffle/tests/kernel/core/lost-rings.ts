/**
 * Closing the last descriptor of a socket that lies in its own queue closes what else lies there. When that is the last master of a
 * terminal, the leader of its session can end right there, and it may be the last holder of another such socket. That one has to close
 * too, in the same call.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Fate, type Stop, tryAll } from "../../../../../lab/combined/core/stops.ts"
import { F, MAX_FILES, P, ProcState, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import { Network, NETWORK_BASE } from "../../../kernel/tables/rows.ts"
import { Ioctl, PtyFlag } from "../../../kernel/tables/termios.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { countsOf } from "../audit/counts.ts"
import { OTHER, WORKER, type World } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { Channel } from "./file-channel.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { close, made, setsid, wordAt } from "./programs.ts"
import { childOf, thread } from "./relatives.ts"
import { as } from "./stopped-sockets.ts"
import { chooseCore } from "./version.ts"

const PROC = "runtime_proc"
/** Where a program has the answer of a call. */
const ANSWER = 256
/** No process here has more descriptors. */
const FEW = 16
/** Several, so that a fixed number of searches isn't enough. */
const MANY = 5

interface Session {
  readonly leader: Task
  readonly master: number
}
/** A terminal whose two sides the caller has. */
function terminal(c: Channel): readonly [number, number] {
  const { f, h } = c
  f.equal("make a terminal", made(h, PROC, "tty_openpt", 0, ANSWER), 0)
  const master = wordAt(h, ANSWER)
  wordAt(h, ANSWER, 0)
  f.equal("unlock it", made(h, PROC, "tty_ioctl", master, Ioctl.TIOCSPTLCK, ANSWER), 0)
  f.equal("its peer", made(h, PROC, "tty_open_peer", master, PtyFlag.NOCTTY, ANSWER), 0)
  return [master, wordAt(h, ANSWER)]
}
/** A socket whose own queue has it and `files`. The descriptor that this answers is the last holder outside. */
function ring(c: Channel, files: readonly number[]): number {
  const [send, receive] = c.pair()
  c.f.equal("send the receiver to itself", c.sendFiles(send, [receive].concat(files)), 0)
  for (const fd of files.concat(send)) c.close(fd)
  return receive
}
/**
 * A child that leads the session of a new terminal, holds a ring with `files` of the caller, and ends at the first signal: its first
 * thread has left, and nobody has begun the other one. The caller has the master then, and no longer the files.
 */
function session(c: Channel, files: readonly number[]): Session {
  const { f, h } = c
  const [master, slave] = terminal(c)
  const leader = childOf(h, h.task, OTHER)
  as(h, leader, () => {
    f.isTrue("no session", setsid(h) > 0)
    f.equal("its terminal", made(h, PROC, "tty_ioctl", slave, Ioctl.TIOCSCTTY, 0), 0)
    f.equal("close the master", close(h, master), 0)
  })
  ring(new Channel(f, h, leader), files)
  thread(h, leader, false)
  h.world.processes.end(leader.slot, THREAD_OVER)
  for (const fd of files.concat(slave)) c.close(fd)
  return { leader, master }
}
/** The ring of the caller has the master of the first session, the ring of that one's leader the next master, and so on. */
class Chain {
  readonly leaders: Task[] = []
  readonly outer: number
  constructor(
    readonly c: Channel,
    sessions: number,
  ) {
    let files: readonly number[] = []
    for (let i = 0; i < sessions; i++) {
      const { leader, master } = session(c, files)
      this.leaders.push(leader)
      files = [master]
    }
    this.outer = ring(c, files)
    // The receivers, and all masters.
    c.checkCounts(2 * sessions + 1, sessions + 1)
    c.f.equal("open sockets", openSockets(c.h.world).length, sessions + 1)
  }
}
function openSockets({ kernel }: World): number[] {
  const files = Array.from({ length: MAX_FILES }, (_, file) => file)
  return files.filter((file) => kernel.fileWord(file, F.Kind) === Kind.SOCKET)
}
/** Sockets that are open though no process has a descriptor for them. Here each holder outside a queue is one. */
function lost(world: World, processes: readonly Task[]): number[] {
  const held = new Set<number>()
  for (const { slot } of processes)
    for (let fd = 0; fd < FEW; fd++) held.add(world.kernel.file(slot, fd))
  return openSockets(world).filter((file) => !held.has(file))
}

/** As `Kernel.recover` does it, in one go. */
function bury({ kernel }: World): void {
  const { core } = kernel
  if (!core) throw new Error("this needs the core in Rust")
  core.bury(WORKER)
  while (core.reapStep()) {}
}
/** A leader has ended, or nothing of its end has begun. */
function isWholeOrOver({ kernel }: World, { slot }: Task): boolean {
  if (kernel.proc(slot, P.State) !== ProcState.Running) return true
  return kernel.proc(slot, P.FirstLeft) !== 0 && kernel.proc(slot, P.Exit) === 0
}

const rings: Cases = {
  "leaders that end while a lost ring is closed give up their own rings"(f) {
    for (const sessions of [1, MANY]) {
      const c = new Channel(f, new Hand(false))
      const { leaders, outer } = new Chain(c, sessions)
      const { kernel } = c.h.world
      for (const { slot } of leaders)
        f.equal("a leader lives", kernel.proc(slot, P.State), ProcState.Running)
      c.close(outer)
      f.isTrue("the descriptor is still there", kernel.file(c.h.task.slot, outer) < 0)
      for (const { slot } of leaders)
        f.equal("a leader has ended", kernel.proc(slot, P.State), ProcState.Zombie)
      c.checkCounts(0, 0)
      f.equal(`sockets left of ${sessions} sessions`, c.socketCount(), 0)
      f.equal("pipes left", countsOf(kernel).pipes, 0)
    }
  },
}
/** Needs a stop before every store, which only the checked build has. */
const interrupted: Cases = {
  "a close that ends a leader with a ring of its own, interrupted at every step"(f) {
    for (const fate of Object.values(Fate)) endsAtEachStep(f, fate)
  },
}
function endsAtEachStep(f: Findings, fate: Fate): void {
  let chain: Chain | undefined
  const stop: Stop = {
    prepare: (h) => {
      chain = new Chain(new Channel(f, h), 1)
    },
    call: (h) => close(h, chain!.outer),
    several: true,
    wakes: true,
  }
  const tried = tryAll("close the outer ring", stop, false, fate, (world) => {
    const { words } = world.kernel
    const at = (word: Network): number => words[NETWORK_BASE + word]!
    const { leaders, c } = chain!
    const wrong = lost(world, leaders.concat(c.h.task))
    const said = wrong.map((file) => `socket file ${file} is open and nobody can reach it`)
    const isPending = at(Network.FirstDropped) !== 0 || at(Network.SearchDue) !== 0
    if (isPending) said.push("cleanup left pending")
    // The page buries a Worker that has ended, and that goes on with what the Worker was ending. Nobody does it for one that lives on.
    if (fate === Fate.GOES_ON) return said
    bury(world)
    const half = leaders.filter((leader) => !isWholeOrOver(world, leader))
    return said.concat(half.map(({ slot }) => `the leader in row ${slot} has ended halfway`))
  })
  f.isTrue(`${fate}: never interrupted`, tried.steps > 0)
  f.equal(fate, tried.bad.join("\n"), "")
  console.log(`   ${fate}: ${tried.steps} steps, ${tried.old} as before, ${tried.done} as after`)
}

const chosen = coreNamed(process.env.LAB_CORE)
await chooseCore(chosen, coreFile)
await runCases(chosen === Core.CHECKED ? { ...rings, ...interrupted } : rings, () => false)
