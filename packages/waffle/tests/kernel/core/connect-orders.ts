/** Both callers are asleep on one TCP handshake. Only the order of resumption changes. */
import { SocketOption } from "../../../kernel/abi/socket-wire.ts"
import { FdFlag } from "../../../kernel/abi/wire.ts"
import { countsOf } from "../audit/counts.ts"
import { auditEpolls } from "../audit/epolls.ts"
import { Errno, Signal } from "../../../kernel/tables/layout.ts"
import { Ready } from "../../../kernel/tables/process.ts"
import { NetErrno, Shut } from "../../../kernel/tables/sockets.ts"
import { eventsOf } from "./eventful.ts"
import { EDGE, EventProgram } from "./eventful-program.ts"
import type { Cases, Findings } from "./findings.ts"
import { secondThread } from "./relatives.ts"
import { inet } from "./socket-steps.ts"
import { handles, interrupt, onWaits, onWakes, type Talker, two } from "./talker.ts"
import { blocked, full, HERE, RAN } from "./waiting-connects.ts"

enum Change {
  Admit,
  Refuse,
  Reset,
  Cancel,
  ResetBetween,
}

const { CONNABORTED, CONNREFUSED, CONNRESET, INPROGRESS, ISCONN } = NetErrno
const { INTR, PIPE } = Errno
const AGAIN = inet(5012)
const BOTH = [false, true] as const
// Linux results before and after reading SO_ERROR, in wake order.
const outcomes = [
  [Change.Admit, 0, [0, 0], [0, 0]],
  [Change.Refuse, CONNREFUSED, [CONNREFUSED, PIPE], [CONNABORTED, PIPE]],
  [Change.Reset, CONNRESET, [CONNRESET, PIPE], [CONNABORTED, PIPE]],
  [Change.Cancel, CONNRESET, [CONNRESET, PIPE], [CONNABORTED, PIPE]],
  [Change.ResetBetween, CONNRESET, [0, CONNRESET], [0, CONNABORTED]],
] as const

function changeAt(server: Talker, listener: number, fd: number, change: Change): void {
  if (change === Change.Cancel) return server.must("shutdown", fd, Shut.WRITE)
  if (change !== Change.Refuse) server.f.equal("make room", server.accept(listener), 0)
  if (change === Change.Reset || change === Change.Refuse)
    server.f.equal("close listener", server.program.close(listener), 0)
}

/** Leave a reset on the new attempt. Only that attempt may collect it. */
function another(server: Talker, fd: number, connected: boolean): void {
  const { f, h } = server
  const flag = h.world.by.setFlags(server.program.by!, fd, FdFlag.NONBLOCK)
  f.equal("set nonblocking", flag, 0)
  server.listener(AGAIN, 0)
  f.equal("fill another queue", server.connect(server.socket(), AGAIN), 0)
  f.equal("new connect", server.connect(fd, AGAIN), connected ? ISCONN : INPROGRESS)
  if (!connected) server.must("shutdown", fd, Shut.BOTH)
}

async function run(
  f: Findings,
  [change, error, ordinary, taken]: (typeof outcomes)[number],
  laterFirst: boolean,
  ask: boolean,
  again: boolean,
): Promise<void> {
  const [h, client, server] = two(f)
  const listener = full(server)
  const fd = client.socket()
  const copy = h.world.five.dup(fd, 0, 0)
  const second = secondThread(h)
  const a = await blocked(client, h.task, fd)
  const b = await blocked(client, second, copy)
  const [firstWake, secondWake] = laterFirst ? [b, a] : [a, b]
  const [first, last] = ask ? taken : ordinary
  changeAt(server, listener, copy, change)
  if (change === Change.Refuse) server.listener(HERE)
  if (change === Change.ResetBetween) {
    f.equal("first wake", await firstWake(), first)
    f.equal("reset between wakes", server.program.close(listener), 0)
  }
  if (ask) f.equal("SO_ERROR", server.option(copy, SocketOption.ERROR), error)
  if (change !== Change.ResetBetween) f.equal("first wake", await firstWake(), first)
  if (again) another(server, copy, first === 0)
  f.equal("second wake", await secondWake(), last)
  const left = again && first !== 0 ? CONNRESET : 0
  f.equal("error left for the new attempt", client.option(fd, SocketOption.ERROR), left)
  f.equal("error taken once", client.option(fd, SocketOption.ERROR), 0)
  f.isWhole(h)
}

/** Add the watches after reservation, then reuse the socket with one epoll left. */
function watched(f: Findings, copies: number): void {
  const [h, client, server] = two(f)
  eventsOf(h.world)
  const listener = full(server)
  const fd = client.socket()
  const fds = Array.from({ length: copies }, () => h.world.five.dup(fd, 0, 0))
  const program = new EventProgram(h)
  program.by = server.program.by
  const epolls = Array.from({ length: 8 }, () => program.epoll()!)
  const pipes = countsOf(h.world.kernel).pipes
  const waits = onWakes(client, () => {
    f.equal("pending pair", countsOf(h.world.kernel).pipes, pipes + 2)
    for (const epoll of epolls)
      for (const copy of fds) f.equal("watch", program.watch(epoll, copy, Ready.Out | EDGE), 0)
    server.must("shutdown", fds[0]!, Shut.WRITE)
    f.equal("both pipes released before accept", countsOf(h.world.kernel).pipes, pipes)
    f.equal("accept the original", server.accept(listener), 0)
  })
  f.equal("direct reset", client.connect(fd, HERE), NetErrno.CONNRESET)
  f.equal("one sleep", waits(), 1)
  f.equal("no admission", client.name(fd, "getpeername"), NetErrno.NOTCONN)
  f.equal("watch lists after shutdown", auditEpolls(h.world.kernel).join(), "")
  for (const epoll of epolls) {
    f.equal("watches woke", program.wait(epoll, 0, copies), 0)
    f.equal("every copy", program.moved, copies)
    if (epoll !== epolls[0]) f.equal("drop epoll", program.close(epoll), 0)
  }
  f.equal("new attempt", client.connect(fd, HERE), 0)
  f.equal("watch the new peer", program.wait(epolls[0]!, 0, copies), 0)
  f.equal("every remaining watch", program.moved, copies)
  f.equal("watch lists after reuse", auditEpolls(h.world.kernel).join(), "")
  f.isWhole(h)
}

/** Nobody waits any more, so a refusal belongs to the next connect. */
function hearsRefusal(server: Talker, fd: number, listener: number): void {
  const { f, h } = server
  f.equal("close listener", server.program.close(listener), 0)
  f.equal("set nonblocking", h.world.by.setFlags(server.program.by!, fd, FdFlag.NONBLOCK), 0)
  f.equal("refusal", server.connect(fd, HERE), CONNREFUSED)
}

export const connectOrders: Cases = {
  "waiting connect woken in vain and interrupted leaves no claim"(f) {
    const [h, client, server] = two(f)
    const listener = full(server)
    const fd = client.socket()
    const handled = handles(client, Signal.INT, RAN)
    const check = (): void => f.isWhole(h)
    const waits = onWaits(client, check, check, () => interrupt(h))
    f.equal("interrupted", client.connect(fd, HERE), INTR)
    f.equal("waited", waits(), 3)
    f.equal("one handler", handled(), 1)
    hearsRefusal(server, fd, listener)
    f.isWhole(h)
  },
  async "waiting connect that failed for both callers leaves no claim"(f) {
    const [h, client, server] = two(f)
    const listener = full(server)
    const fd = client.socket()
    const first = await blocked(client, h.task, fd)
    const second = await blocked(client, secondThread(h), fd)
    f.isWhole(h)
    f.equal("close listener", server.program.close(listener), 0)
    f.equal("first", await first(), CONNREFUSED)
    f.isWhole(h)
    f.equal("second", await second(), PIPE)
    const next = full(server)
    f.equal("set nonblocking", h.world.by.setFlags(h.task, fd, FdFlag.NONBLOCK), 0)
    f.equal("new attempt", server.connect(fd, HERE), INPROGRESS)
    hearsRefusal(server, fd, next)
    f.isWhole(h)
  },
  async "waiting connect hears nothing of the listener that its socket became"(f) {
    const [h, client, server] = two(f)
    full(server)
    const fd = client.socket()
    const resume = await blocked(client, h.task, fd)
    server.must("shutdown", fd, Shut.BOTH)
    server.must("listen", fd, 0)
    f.equal("the old attempt ended", await resume(), PIPE)
    f.isWhole(h)
  },
  "waiting connect with 264 watches can be cancelled": (f) => watched(f, 33),
  "waiting connect with every watch can be cancelled": (f) => watched(f, 256),
  async "waiting connect orders after admission, refusal, reset or shutdown"(f) {
    const orders = BOTH.flatMap((reverse) =>
      BOTH.flatMap((ask) => BOTH.map((again) => ({ reverse, ask, again }))),
    )
    for (const row of outcomes) {
      for (const { reverse, ask, again } of orders) {
        const before = f.wrong.length
        await run(f, row, reverse, ask, again)
        if (before !== f.wrong.length)
          f.wrong.push(`${Change[row[0]]}, reverse=${reverse}, SO_ERROR=${ask}, again=${again}`)
      }
    }
  },
  async "waiting connect cannot take a later attempt's reset even before its first wake"(f) {
    const [h, client, server] = two(f)
    full(server)
    const fd = client.socket()
    const resume = await blocked(client, h.task, fd)
    server.must("shutdown", fd, Shut.READ)
    f.equal("take the old reset", server.option(fd, SocketOption.ERROR), CONNRESET)
    another(server, fd, false)
    f.equal("the old attempt ended", await resume(), PIPE)
    f.equal("the new reset remains", server.option(fd, SocketOption.ERROR), CONNRESET)
    f.isWhole(h)
  },
}
