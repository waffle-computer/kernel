/** One TCP handshake can outlive its caller and have more than one waiter. */
import { SocketOption, TypeFlag } from "../../../kernel/abi/socket-wire.ts"
import { Clock } from "../../../kernel/abi/wire.ts"
import { Errno, P, Signal, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import { Domain, NetErrno, Shut, SocketType } from "../../../kernel/tables/sockets.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { type Cases, type Findings, holdsTime } from "./findings.ts"
import { inTime, toRead, toWrite } from "./polling.ts"
import { Program } from "./program.ts"
import { secondThread } from "./relatives.ts"
import { inet, putAddress } from "./socket-steps.ts"
import { handles, interrupt, onWaits, onWakes, Talker, two } from "./talker.ts"

export const HERE = inet(5010)
const NOW = inTime(Clock.MONOTONIC, 0)
const DEADLINE = 1000
export const RAN = 1
const QUICK = SocketType.STREAM | TypeFlag.NONBLOCK

export function full(server: Talker): number {
  const listener = server.listener(HERE, 0)
  server.f.equal("fill the queue", server.connect(server.socket(), HERE), 0)
  return listener
}

function shutdownPending(f: Findings, how: Shut): void {
  const [h, client, server] = two(f)
  const listener = full(server)
  const fd = client.socket(Domain.INET4, QUICK)
  const copy = h.world.five.dup(fd, 0, 0)
  f.equal("connect", client.connect(fd, HERE), NetErrno.INPROGRESS)
  const waits = onWakes(client, () => server.must("shutdown", copy, how))
  f.equal("poll", client.program.poll(toRead(fd), toWrite(fd)), 0)
  f.equal("poll slept", waits(), 1)
  f.equal("reset", client.program.heard, "1 err+hup, 2 out+err+hup")
  f.equal("peer", client.name(fd, "getpeername"), NetErrno.NOTCONN)
  f.equal("error", server.option(copy, SocketOption.ERROR), NetErrno.CONNRESET)
  f.equal("only once", client.option(fd, SocketOption.ERROR), 0)
  f.equal("accept original", server.accept(listener), 0)
  f.equal("empty queue", server.program.poll(toRead(listener), NOW), 0)
  f.equal("no other client", server.program.heard, "2 time")
  f.equal("still unconnected", client.name(fd, "getpeername"), NetErrno.NOTCONN)
  f.equal("retry", client.connect(fd, HERE), 0)
  f.equal("accept retry", server.accept(listener), 0)
  f.isWhole(h)
}

/** Hold a real guest call suspended until this thread's turn to resume. */
export async function blocked({ h }: Talker, by: Task, fd: number): Promise<() => Promise<number>> {
  const sleeping = Promise.withResolvers<void>()
  const awake = Promise.withResolvers<void>()
  let parked = false
  const program = new Program(h, 8, undefined, () => {
    if (parked) throw new Error("connect waited again after completion")
    parked = true
    sleeping.resolve()
    return awake.promise
  })
  program.by = by
  const result = program.promisedConnect(fd, ...putAddress(program.place.memory!, HERE))
  await Promise.race([sleeping.promise, result])
  if (!parked) throw new Error("connect did not wait")
  const { kernel } = h.world
  const before = kernel.proc(by.slot, P.Wake)
  return () => {
    if (kernel.proc(by.slot, P.Wake) === before) throw new Error("connect did not wake")
    awake.resolve()
    return result
  }
}

/** Advance to the deadline the call actually gave the host, including clock rounding. */
export function expires(client: Talker, fd: number, expected: NetErrno): void {
  client.limit(fd, SocketOption.SNDTIMEO, DEADLINE)
  const caller = client.program.by ?? client.h.task
  holdsTime((clock) => {
    const waits = onWaits(client, () => void (clock.at = caller.deadline))
    client.f.equal("connect at the deadline", client.connect(fd, HERE), expected)
    client.f.equal("one deadline", waits(), 1)
  })
}

function afterCallerLeaves(f: Findings, exits: boolean): void {
  const [h, first, other] = two(f)
  const listener = full(first)
  const fd = first.socket()
  const { kernel } = h.world
  let retry = first
  if (exits) {
    const slot = other.program.by!.slot
    f.equal("connect sleeps", other.connect(fd, HERE), undefined)
    kernel.end(slot, THREAD_OVER)
    retry = new Talker(f, h, secondThread(h))
    f.equal("the thread slot was reused", retry.program.by!.slot, slot)
  } else {
    const handled = handles(first, Signal.INT, RAN)
    onWakes(first, () => interrupt(h))
    f.equal("interrupted", first.connect(fd, HERE), Errno.INTR)
    f.equal("one handler", handled(), 1)
  }
  expires(retry, fd, NetErrno.ALREADY)
  f.equal("accept original", first.accept(listener), 0)
  f.equal("the handshake survived", retry.name(fd, "getpeername"), HERE.join())
  f.equal("accept the pending client", first.accept(listener), 0)
  f.isWhole(h)
}

export const waitingConnects: Cases = {
  "waiting connect ends on a duplicated client's read shutdown": (f) =>
    shutdownPending(f, Shut.READ),
  "waiting connect ends on a duplicated client's write shutdown": (f) =>
    shutdownPending(f, Shut.WRITE),
  "waiting connect ends on a duplicated client's full shutdown": (f) =>
    shutdownPending(f, Shut.BOTH),
  "waiting connect sees a reset when another thread shuts down the client"(f) {
    const [h, client, server] = two(f)
    const listener = full(server)
    const fd = client.socket()
    const waits = onWakes(client, () => server.must("shutdown", fd, Shut.BOTH))
    f.equal("direct reset", client.connect(fd, HERE), NetErrno.CONNRESET)
    f.equal("slept once", waits(), 1)
    f.equal("no deferred reset", client.option(fd, SocketOption.ERROR), 0)
    f.equal("accept original", server.accept(listener), 0)
    f.equal("retry", client.connect(fd, HERE), 0)
    f.isWhole(h)
  },
  "waiting connect goes on when its limit goes below zero meanwhile"(f) {
    const [h, client, server] = two(f)
    const listener = full(server)
    const fd = client.socket()
    const waits = onWaits(
      client,
      () => client.limit(fd, SocketOption.SNDTIMEO, -1000),
      () => f.equal("accept", server.accept(listener), 0),
    )
    f.equal("connect", client.connect(fd, HERE), 0)
    f.equal("waits", waits(), 2)
    f.isWhole(h)
  },
  "waiting connect interrupted by a handler": (f) => afterCallerLeaves(f, false),
  "waiting connect survives thread exit and slot reuse": (f) => afterCallerLeaves(f, true),
}
