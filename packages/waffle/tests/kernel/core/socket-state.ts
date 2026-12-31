/** A socket belongs to the open file. Threads and descriptors can come and go while it is connecting. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { SocketOption, TypeFlag } from "../../../kernel/abi/socket-wire.ts"
import { Clock, FdFlag, FT_SOCKET, SetTime } from "../../../kernel/abi/wire.ts"
import { Errno, P } from "../../../kernel/tables/layout.ts"
import { Domain, NetErrno, Shut, SocketType } from "../../../kernel/tables/sockets.ts"
import { setProcessWord } from "../processes.ts"
import { USERS } from "../world.ts"
import { connectOrders } from "./connect-orders.ts"
import { type Cases, isInRust } from "./findings.ts"
import { inTime, toRead, toWrite } from "./polling.ts"
import { setTimesOpen, umask, unlink } from "./programs.ts"
import { childOf } from "./relatives.ts"
import { expires, full, HERE, waitingConnects } from "./waiting-connects.ts"
import { capacity, crowded, polling } from "./socket-pollers.ts"
import { inet, unix } from "./socket-steps.ts"
import { onWakes, Talker, two } from "./talker.ts"

const ELSEWHERE = inet(5011)
const QUICK = SocketType.STREAM | TypeFlag.NONBLOCK
const NOW = inTime(Clock.MONOTONIC, 0)
const BYTE = 0x37
const PATH = "/open/endpoint"

function pending(client: Talker): number {
  const fd = client.socket(Domain.INET4, QUICK)
  client.f.equal("start connecting", client.connect(fd, HERE), NetErrno.INPROGRESS)
  return fd
}

function poll({ f, program }: Talker, fd: number, expected: string): void {
  f.equal("poll", program.poll(toRead(fd), toWrite(fd), NOW), 0)
  f.equal("readiness", program.heard, expected)
}

function fresh({ f, program }: Talker, fd: number): void {
  f.equal("fstat of a fresh socket", program.fstat(fd), 0)
  f.equal("kind", program.facts.type, FT_SOCKET)
  f.equal("initial mode", program.facts.mode, 0o777)
  f.equal("initial atime", program.fileTimes.accessed, 0n)
  f.equal("initial mtime", program.fileTimes.modified, 0n)
  f.equal("initial ctime", program.fileTimes.changed, 0n)
}

export const socketState: Cases = {
  ...waitingConnects,
  ...connectOrders,
  "socket state belongs to the connecting socket even while its listener closes"(f) {
    const [h, client, server] = two(f)
    const listener = full(server)
    const fd = client.socket()
    const copy = h.world.five.dup(fd, 0, 0)
    const waits = onWakes(client, () => {
      f.equal("late flag", h.world.by.setFlags(server.program.by!, copy, FdFlag.NONBLOCK), 0)
      poll(server, copy, "3 time")
      f.equal("another connect", server.connect(copy, HERE), NetErrno.ALREADY)
      f.equal("close", server.program.close(listener), 0)
      f.equal("before the waiter resumes", server.connect(copy, HERE), NetErrno.ALREADY)
      server.listener(HERE)
    })
    f.equal("direct refusal", client.connect(fd, HERE), NetErrno.CONNREFUSED)
    f.equal("one wait", waits(), 1)
    f.equal("no deferred refusal", client.option(copy, SocketOption.ERROR), 0)
    f.equal("retry on the new listener", client.connect(copy, HERE), 0)
    f.isWhole(h)
  },
  "socket state survives the send deadline and completes without another connect"(f) {
    const [h, client, server] = two(f)
    const listener = full(server)
    const fd = client.socket()
    expires(client, fd, NetErrno.INPROGRESS)
    expires(client, fd, NetErrno.ALREADY)
    f.equal("no error", client.option(fd, SocketOption.ERROR), 0)
    poll(client, fd, "3 time")
    f.equal("make room", server.accept(listener), 0)
    poll(client, fd, "2 out")
    f.equal("send", client.send(fd, BYTE, 1), 0)
    f.equal("accept that connection", server.accept(listener), 0)
    server.receives(server.told, BYTE, 1)
    f.equal("first report", client.connect(fd, HERE), 0)
    f.equal("already connected", client.connect(fd, HERE), NetErrno.ISCONN)
    f.isWhole(h)
  },
  "socket state on a full TCP listener survives a fork and reports refusal once"(f) {
    const h = new Hand(false)
    const server = new Talker(f, h)
    const listener = full(server)
    const fd = pending(server)
    const child = new Talker(f, h, childOf(h, h.task))
    f.equal("close original", server.program.close(fd), 0)
    f.equal("no new destination", child.connect(fd, ELSEWHERE), NetErrno.ALREADY)
    f.equal("peer unknown", child.name(fd, "getpeername"), NetErrno.NOTCONN)
    f.equal("no error yet", child.option(fd, SocketOption.ERROR), 0)
    server.must("shutdown", listener, Shut.READ)
    server.must("listen", listener, 3)
    poll(child, fd, "1 in+err+hup, 2 out+err+hup")
    f.equal("refusal", child.option(fd, SocketOption.ERROR), NetErrno.CONNREFUSED)
    f.equal("consumed", child.option(fd, SocketOption.ERROR), 0)
    f.equal("reset", child.connect(fd, HERE), NetErrno.CONNABORTED)
    f.equal("new connection", child.connect(fd, HERE), 0)
    f.isWhole(h)
  },
  "waiting connect sees a reset after admission before the caller wakes"(f) {
    const [h, client, server] = two(f)
    const listener = full(server)
    const fd = client.socket()
    const waits = onWakes(client, () => {
      f.equal("make room", server.accept(listener), 0)
      f.equal("reset the admitted client", server.program.close(listener), 0)
    })
    f.equal("connect", client.connect(fd, HERE), NetErrno.CONNRESET)
    f.equal("one sleep", waits(), 1)
    f.equal("no deferred reset", client.option(fd, SocketOption.ERROR), 0)
    f.equal("no peer", client.name(fd, "getpeername"), NetErrno.NOTCONN)
    server.listener(ELSEWHERE)
    f.equal("new attempt", client.connect(fd, ELSEWHERE), 0)
    f.equal("only one success", client.connect(fd, ELSEWHERE), NetErrno.ISCONN)
    f.isWhole(h)
  },
  "waiting connect reports a reset after admission through SO_ERROR or connect"(f) {
    for (const ask of [true, false]) {
      const [h, client, server] = two(f)
      const listener = full(server)
      const fd = pending(client)
      f.equal("make room", server.accept(listener), 0)
      f.equal("reset the admitted client", server.program.close(listener), 0)
      f.equal("no peer", client.name(fd, "getpeername"), NetErrno.NOTCONN)
      poll(client, fd, "1 in+err+hup, 2 out+err+hup")
      if (ask) {
        f.equal("deferred reset", client.option(fd, SocketOption.ERROR), NetErrno.CONNRESET)
        f.equal("already taken", client.option(fd, SocketOption.ERROR), 0)
        poll(client, fd, "1 in+hup, 2 out+hup")
      }
      const expected = ask ? NetErrno.CONNABORTED : NetErrno.CONNRESET
      f.equal("next connect", client.connect(fd, HERE), expected)
      f.equal("no more errors", client.option(fd, SocketOption.ERROR), 0)
      poll(client, fd, "1 hup, 2 out+hup")
      f.isWhole(h)
    }
  },
  "socket state preserves arrival order across cancellation and a larger backlog"(f) {
    const h = new Hand(false)
    const server = new Talker(f, h)
    const listener = full(server)
    const first = pending(server)
    const middle = pending(server)
    const last = pending(server)
    f.equal("withdraw one", server.program.close(middle), 0)
    server.must("listen", listener, 1)
    poll(server, first, "2 out")
    poll(server, last, "3 time")
    f.equal("original", server.accept(listener), 0)
    poll(server, last, "2 out")
    for (const fd of [first, last]) {
      f.equal("client sends", server.send(fd, fd, 1), 0)
      f.equal("server accepts", server.accept(listener), 0)
      server.receives(server.told, fd, 1)
    }
    poll(server, listener, "3 time")
    f.isWhole(h)
  },
  "socket state reserves pairs without blocking another process from accepting"(f) {
    const h = new Hand(false)
    const busy = new Talker(f, h)
    const other = new Talker(f, h, h.world.tasks[1]!)
    const separate = other.listener(ELSEWHERE)
    f.equal("another server has a client", other.connect(other.socket(), ELSEWHERE), 0)
    const listener = full(busy)
    const pairs = capacity(busy)
    const clients = Array.from({ length: pairs - 2 }, () => pending(busy))
    const next = busy.socket(Domain.INET4, QUICK)
    f.equal("no pair left", busy.connect(next, HERE), Errno.NFILE)
    f.equal("the other accept needs no new pair", other.accept(separate), 0)
    f.equal("room at the first listener", busy.accept(listener), 0)
    poll(busy, clients[0]!, "2 out")
    f.equal("cancel the last request", busy.program.close(clients.pop()!), 0)
    f.equal("reuse the freed pair", busy.connect(next, HERE), NetErrno.INPROGRESS)
    f.equal("close the full listener", busy.program.close(listener), 0)
    f.equal("admitted", busy.option(clients.shift()!, SocketOption.ERROR), NetErrno.CONNRESET)
    f.equal("still pending", busy.option(next, SocketOption.ERROR), NetErrno.CONNREFUSED)
    f.isWhole(h)
  },
  "socket state wakes every polling process on a large backlog change"(f) {
    const client = crowded(f)
    const { h } = client
    const server = new Talker(f, h, h.world.tasks[1]!)
    const listener = full(server)
    const pairs = capacity(client)
    const clients = Array.from({ length: pairs - 1 }, () => pending(client))
    const awake = polling(client, clients.map(toWrite))
    server.must("listen", listener, pairs)
    const observer = awake()
    const last = clients.at(-1)!
    poll(observer, last, "2 out")
    for (let n = 0; n < pairs; n++) f.equal("accept", server.accept(listener), 0)
    const peer = server.told
    const send = (): void => f.equal("send", server.send(peer, BYTE, 1), 0)
    // The earlier poll could leave a bit here. The same thread can arm it again.
    onWakes(observer, send)
    f.equal("poll for input", observer.program.poll(toRead(last)), 0)
    f.equal("readable", observer.program.heard, "1 in")
    observer.receives(last, BYTE, 1)
    const wake = (): number => h.world.kernel.proc(observer.program.by!.slot, P.Wake)
    const before = wake()
    send()
    f.equal("ordinary wake cleared the bit", wake(), before)
    f.isWhole(h)
  },
  "socket state on a bound descriptor stays apart from its path"(f) {
    const h = new Hand(false)
    const server = new Talker(f, h)
    const { program } = server
    const fd = server.socket(Domain.UNIX)
    fresh(server, fd)
    f.equal("before bind", program.fchmod(fd, 0o660), 0)
    umask(h, 0o027)
    server.bind(fd, unix(PATH))
    const copy = h.world.five.dup(fd, 0, 0)
    f.equal("through the copy", program.fchmod(copy, 0o610), 0)
    f.equal("set the times", setTimesOpen(h, copy), 0)
    f.equal("path", program.stat(PATH), 0)
    f.equal("mode at bind less umask", program.facts.mode, 0o640)
    f.isTrue("path has its own times", program.fileTimes.modified !== 9_876_543_210_987n)
    f.equal("change the path", program.chmod(PATH, 0o700), 0)
    f.equal("unlink", unlink(h, PATH), 0)
    f.equal("original", program.fstat(fd), 0)
    f.equal("mode after unlink", program.facts.mode, 0o610)
    f.equal("atime", program.fileTimes.accessed, 1_234_567_890_123n)
    f.equal("mtime", program.fileTimes.modified, 9_876_543_210_987n)
    f.isTrue("ctime was set", program.fileTimes.changed > 0n)
    isInRust(f, h, "fd_filestat_set_mode", "fd_filestat_set_times")
    f.isWhole(h)
  },
  "socket state checks ownership and write permission through an inherited descriptor"(f) {
    const h = new Hand(false)
    h.addProc()
    const owner = new Talker(f, h, h.task)
    const [fd, peer] = owner.pair()
    const child = childOf(h, h.task)
    const link = `/proc/self/fd/${fd}`
    const other = new Talker(f, h, child)
    const { uid, gid } = USERS[1]!
    setProcessWord(h.world.kernel, child.slot, P.Uid, uid)
    setProcessWord(h.world.kernel, child.slot, P.Gid, gid)
    f.equal("owner via proc", owner.program.chmod(link, 0o600), 0)
    f.equal("shared mode", other.program.fstat(fd), 0)
    f.equal("owner only", other.program.facts.mode, 0o600)
    f.equal("different owner", other.program.fchmod(fd, 0o660), Errno.PERM)
    const now = SetTime.ATIME_NOW | SetTime.MTIME_NOW
    h.world.seat.proc = child
    f.equal("explicit times", setTimesOpen(h, fd), Errno.PERM)
    f.equal("current times", setTimesOpen(h, fd, now), Errno.ACCES)
    f.equal("other endpoint is writable", setTimesOpen(h, peer, now), 0)
    f.equal("other end", owner.program.fstat(peer), 0)
    f.isTrue("both times advanced", owner.program.fileTimes.accessed > 0n)
    f.equal("same time", owner.program.fileTimes.accessed, owner.program.fileTimes.modified)
    f.isWhole(h)
  },
  "socket state starts fresh on accept and row reuse"(f) {
    const h = new Hand(false)
    const server = new Talker(f, h)
    const { program } = server
    const listener = server.listener(HERE)
    f.equal("listener mode", program.fchmod(listener, 0o620), 0)
    f.equal("listener times", setTimesOpen(h, listener), 0)
    f.equal("client", server.connect(server.socket(), HERE), 0)
    f.equal("accept", server.accept(listener), 0)
    const accepted = server.told
    fresh(server, accepted)
    f.equal("accepted mode", program.fchmod(accepted, 0), 0)
    f.equal("only atime", setTimesOpen(h, accepted, SetTime.ATIME), 0)
    f.equal("fstat", program.fstat(accepted), 0)
    f.equal("mode zero", program.facts.mode, 0)
    f.equal("accepted atime", program.fileTimes.accessed, 1_234_567_890_123n)
    f.equal("mtime unchanged", program.fileTimes.modified, 0n)
    f.equal("close", program.close(accepted), 0)
    fresh(server, server.socket(Domain.INET4, SocketType.DGRAM))
    f.isWhole(h)
  },
}
