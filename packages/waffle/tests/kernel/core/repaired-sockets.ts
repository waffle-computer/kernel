/** The cases of `repaired.ts` about sockets: who hears of a change, and what a call says that others have ended. */
import { Message } from "../../../kernel/abi/socket-wire.ts"
import { Domain, Shut } from "../../../kernel/core-ts/terminals/kernel/sockets.ts"
import { Errno } from "../core.ts"
import type { Cases, Findings } from "./findings.ts"
import { toWrite } from "./polling.ts"
import { inet } from "./socket-steps.ts"
import { onWakes, type Talker, two } from "./talker.ts"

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
}
