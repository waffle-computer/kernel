/** The calls of the page's own sockets, for `stopped.ts`: no program makes these. */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import {
  Domain,
  NetErrno,
  newAddress,
  type Sockets,
  SocketType,
} from "../../../kernel/core-ts/terminals/kernel/sockets.ts"
import { Socket } from "../../../kernel/core-ts/terminals/kernel/rows.ts"
import { BLOCK_BYTES, P } from "../core.ts"
import { OTHER } from "../world.ts"
import { PipesInRust } from "../../../kernel/core/pipes-in-rust.ts"
import { openGateway, reachesOthersBy, settle, socketWord } from "./gateways.ts"
import { coreOf } from "./page-world.ts"
import { net, netWith, socketPair, waits, write } from "./programs.ts"
import { childOf } from "./relatives.ts"
import { inet, RESULT } from "./socket-steps.ts"
import { socketsOf } from "./sockets.ts"
import { as } from "./stopped-sockets.ts"

const PORT = 5000
const FAR = inet(80, [93, 184, 216, 34])
const NAME = new TextEncoder().encode("service")
const INODE = 77
const LITTLE = 100
/** More than one step of a read brings. */
const LONG = 20_000

const socket = (h: Hand, domain = Domain.INET4): number =>
  net(h, "socket", domain, SocketType.STREAM, 0, RESULT)
const accept = (h: Hand): number => net(h, "accept4", 0, 0, 0, 0, RESULT)
/** Makes a call of the page with descriptor `fd`: in Rust, or in the system whose core is in TypeScript. */
function call(
  h: Hand,
  fd: number,
  inRust: (core: NonNullable<Hand["world"]["kernel"]["core"]>, slot: number) => number | undefined,
  inTypeScript: (sockets: Sockets, file: number) => number,
): number {
  const { kernel } = h.world
  const { slot } = h.task
  if (!kernel.core) return inTypeScript(socketsOf(kernel), kernel.file(slot, fd))
  const answer = inRust(kernel.core, slot)
  if (answer === undefined) throw new Error("not in Rust")
  return answer
}
const opens = ({ task, world }: Hand): number => openGateway(world.kernel, task.slot, 0)
const settles = ({ task, world }: Hand, errno: number): number =>
  settle(world.kernel, task.slot, 1, errno)
/** Descriptor 0 is a gateway, and has accepted a connection as 1. A child waits until that is made. */
function asked(h: Hand): void {
  socket(h)
  reachesOthersBy(h.world.kernel, h.task.slot, 0)
  const child = childOf(h, h.task, OTHER)
  as(h, child, () => {
    socket(h)
    waits(() => netWith(h, "connect", 1, FAR))
  })
  accept(h)
}
/** The number of the server that descriptor 0 is. */
const serverOf = ({ task, world }: Hand): number =>
  socketWord(world.kernel, task.slot, 0, Socket.Inode)
const dial = (h: Hand): number =>
  call(
    h,
    1,
    (core, slot) => core.dial(slot, 1, inet(PORT), serverOf(h)),
    (sockets, file) => sockets.connect(h.task.slot, file, { ...newAddress(), port: PORT }, false),
  )
/** The page copies so much out of a connection itself, and then says that it has. */
const readLong = (h: Hand): number =>
  call(
    h,
    1,
    (_, slot) => {
      const came = new PipesInRust(coreOf(h.world), slot).read(1, LONG)
      return typeof came === "object" ? came.length : came
    },
    (sockets, file) => sockets.read(h.task.slot, file, false, new Uint8Array(LONG), false),
  )

export const GATEWAY_STOPS: Readonly<Record<string, Stop>> = {
  "open a gateway": { prepare: (h) => void socket(h), call: opens },
  "say that a connection is made, for somebody who waits": {
    prepare: asked,
    call: (h) => settles(h, 0),
    wakes: true,
  },
  "say that a connection can't be made, for somebody who waits": {
    prepare: asked,
    call: (h) => settles(h, NetErrno.CONNREFUSED),
    wakes: true,
  },
  "name a socket after a file of the page": {
    prepare: (h) => void socket(h, Domain.UNIX),
    call: (h) =>
      call(
        h,
        0,
        (core, slot) => core.bindToFile(slot, 0, NAME, INODE),
        (sockets, file) =>
          sockets.bind(file, { ...newAddress(), domain: Domain.UNIX, name: NAME, inode: INODE }),
      ),
  },
  "connect to one server, where somebody waits": {
    prepare: (h) => {
      socket(h)
      netWith(h, "bind", 0, inet(PORT))
      net(h, "listen", 0, 1)
      const child = childOf(h, h.task, OTHER)
      as(h, child, () => waits(() => accept(h)))
      socket(h)
    },
    call: dial,
    wakes: true,
  },
  "a long read of the page, for somebody who waits for room": {
    prepare: (h) => {
      socketPair(h)
      const child = childOf(h, h.task, OTHER)
      write(h, 0, BLOCK_BYTES)
      as(h, child, () => waits(() => write(h, 0, LITTLE)))
    },
    call: readLong,
    wakes: true,
  },
}
