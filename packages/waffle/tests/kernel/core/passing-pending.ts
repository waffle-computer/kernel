/** A full TCP listener reserves a child for a client. The open file, even in a message, owns that attempt. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { SocketOption, TypeFlag } from "../../../kernel/abi/socket-wire.ts"
import { Domain, NetErrno, Shut, SocketType } from "../../../kernel/tables/sockets.ts"
import { countsOf } from "../audit/counts.ts"
import { Channel } from "./file-channel.ts"
import type { Cases, Findings } from "./findings.ts"
import { inet } from "./socket-steps.ts"

const ADDRESS = inet(5012)
const BYTE = 0x47

function connecting(f: Findings) {
  const c = new Channel(f, new Hand(false))
  const listener = c.listener(ADDRESS, 0)
  const first = c.socket()
  f.equal("fill backlog", c.connect(first, ADDRESS), 0)
  const [send, receive] = c.pair()
  const next = c.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
  f.equal("pending", c.connect(next, ADDRESS), NetErrno.INPROGRESS)
  f.equal("transfer pending client", c.sendFiles(send, [next]), 0)
  c.close(next)
  c.checkCounts(1, 0)
  return { c, listener, first, send, receive }
}

function closeAll(c: Channel, ...files: number[]): void {
  for (const fd of files) c.close(fd)
  c.checkCounts(0, 0)
  c.f.equal("no pipes left", countsOf(c.h.world.kernel).pipes, 0)
  c.f.equal("no socket rows left", c.socketCount(), 0)
}

export const pending: Cases = {
  "a pending client can finish connecting while only a Unix message holds it"(f) {
    const { c, listener, first, send, receive } = connecting(f)
    f.equal("admit next", c.accept(listener), 0)
    const firstPeer = c.told
    c.close(first)
    const fd = c.one(receive)
    f.equal("finish", c.connect(fd, ADDRESS), 0)
    f.equal("accept promoted child", c.accept(listener), 0)
    const peer = c.told
    f.equal("send on the new connection", c.send(fd, BYTE, 1), 0)
    c.receives(peer, BYTE, 1)
    closeAll(c, firstPeer, peer, fd, listener, send, receive)
  },
  "discarding a pending client cancels its reserved child"(f) {
    const { c, listener, first, send, receive } = connecting(f)
    c.close(receive)
    f.equal("accept only the first", c.accept(listener), 0)
    const peer = c.told
    const replacement = c.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
    f.equal("space for the replacement", c.connect(replacement, ADDRESS), 0)
    f.equal("accept replacement", c.accept(listener), 0)
    closeAll(c, c.told, replacement, peer, first, listener, send)
  },
  "a refused client in a message can reconnect without keeping the old peer"(f) {
    const { c, listener, first, send, receive } = connecting(f)
    c.must("shutdown", listener, Shut.READ)
    c.must("listen", listener, 1)
    const fd = c.one(receive)
    f.equal("no peer", c.name(fd, "getpeername"), NetErrno.NOTCONN)
    f.equal("refusal", c.option(fd, SocketOption.ERROR), NetErrno.CONNREFUSED)
    f.equal("consumed", c.option(fd, SocketOption.ERROR), 0)
    f.equal("reset", c.connect(fd, ADDRESS), NetErrno.CONNABORTED)
    f.equal("retry", c.connect(fd, ADDRESS), 0)
    f.equal("accept retry", c.accept(listener), 0)
    closeAll(c, c.told, first, fd, send, receive, listener)
  },
}
