/** The cases of `repaired.ts` about sockets: who hears of a change, and what a call says that others have ended. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Message } from "../../../kernel/abi/socket-wire.ts"
import { Ready } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import { Ctl, EpollBit } from "../../../kernel/core-ts/terminals/kernel/epoll.ts"
import {
  Domain,
  NetErrno,
  Shut,
  SocketType,
} from "../../../kernel/core-ts/terminals/kernel/sockets.ts"
import { Errno } from "../core.ts"
import type { Cases, Findings } from "./findings.ts"
import { forErrors, toWrite } from "./polling.ts"
import { inet } from "./socket-steps.ts"
import { onWakes, Talker, two } from "./talker.ts"
import { Watching } from "./watching.ts"

const HERE = inet(5000)
const ONE = 0x4f
/** More than a connection has room for. */
const TOO_MUCH = 100_000
const KINDS = [
  [Domain.INET4, "of the internet"],
  [Domain.UNIX, "of this computer"],
] as const

/** The two ends of a new connection. */
function ends(talker: Talker, domain: Domain): readonly [number, number] {
  if (domain === Domain.UNIX) return talker.pair()
  const listener = talker.listener(HERE)
  const client = talker.socket()
  talker.f.equal("connect", talker.connect(client, HERE), 0)
  talker.f.equal("accept", talker.accept(listener), 0)
  return [client, talker.told]
}
/** Nothing more has room in it. */
function fill(talker: Talker, fd: number): void {
  talker.f.equal("fill", talker.send(fd, ONE, TOO_MUCH, Message.DONTWAIT), 0)
}
/** A case for each kind of connection. */
const ofBoth = (name: string, run: (f: Findings, domain: Domain) => void): Cases =>
  Object.fromEntries(KINDS.map(([domain, kind]) => [`${name}, ${kind}`, (f) => run(f, domain)]))

export const socketCases: Cases = {
  ...ofBoth("a shutdown ends a send of another thread that waits for room", (f, domain) => {
    const [h, writer, other] = two(f)
    const [one] = ends(writer, domain)
    fill(writer, one)
    onWakes(writer, () => other.must("shutdown", one, Shut.WRITE))
    f.equal("send", writer.send(one, ONE, 1, Message.NOSIGNAL), Errno.PIPE)
    f.isWhole(h)
  }),
  "a shutdown ends a poll of another thread that waits for room"(f) {
    const [h, writer, other] = two(f)
    const [one] = ends(writer, Domain.INET4)
    fill(writer, one)
    onWakes(writer, () => other.must("shutdown", one, Shut.WRITE))
    f.equal("poll", writer.program.poll(toWrite(one)), 0)
    f.equal("what poll says", writer.program.heard, "1 out")
    f.isWhole(h)
  },
  ...ofBoth("a poll for errors hears of a reset after the end of the bytes", (f, domain) => {
    const [h, waiter, other] = two(f)
    const [one, there] = ends(waiter, domain)
    f.equal("send", waiter.send(one, ONE), 0)
    other.must("shutdown", there, Shut.WRITE)
    onWakes(waiter, () => f.equal("close", other.program.close(there), 0))
    f.equal("poll", waiter.program.poll(forErrors(one)), 0)
    f.equal("what poll says", waiter.program.heard, "1 err+hup")
    f.isWhole(h)
  }),
  ...ofBoth("an epoll hears of a reset after the end of the bytes", (f, domain) => {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const watching = new Watching(h)
    const [one, there] = ends(talker, domain)
    f.equal("send", talker.send(one, ONE), 0)
    talker.must("shutdown", there, Shut.WRITE)
    const epoll = watching.create()
    const errors = Ready.Err | Ready.Hup
    watching.control(epoll, Ctl.ADD, one, errors | EpollBit.ET)
    f.equal("what it tells first", watching.told(epoll).join(), "")
    f.equal("close", talker.program.close(there), 0)
    f.equal("what it tells then", watching.told(epoll).join(), `${errors},${one}`)
    f.isWhole(h)
  }),
  ...ofBoth("a poll for errors hears that both sides have shut down", (f, domain) => {
    const [h, waiter, other] = two(f)
    const [one, there] = ends(waiter, domain)
    other.must("shutdown", there, Shut.WRITE)
    onWakes(waiter, () => other.must("shutdown", one, Shut.WRITE))
    f.equal("poll", waiter.program.poll(forErrors(one)), 0)
    f.equal("what poll says", waiter.program.heard, "1 hup")
    f.isWhole(h)
  }),
  "a datagram that nobody takes ends a receive and a poll of another thread"(f) {
    const [h, waiter, other] = two(f)
    const fd = waiter.socket(Domain.INET4, SocketType.DGRAM)
    f.equal("connect", waiter.connect(fd, HERE), 0)
    const sends = (): void => f.equal("send", other.send(fd, ONE), 0)
    onWakes(waiter, sends)
    f.equal("receive", waiter.receive(fd), NetErrno.CONNREFUSED)
    onWakes(waiter, sends)
    f.equal("poll", waiter.program.poll(forErrors(fd)), 0)
    f.equal("what poll says", waiter.program.heard, "1 err")
    f.isWhole(h)
  },
}
