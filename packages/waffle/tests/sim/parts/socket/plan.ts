/** Processes that share a listener, others that connect to it, and what both sides of each connection do with it. */
import { KernelRows as K } from "../../../kernel/core.ts"
import type { Checked } from "../../lock/changes.ts"
import { AT } from "../../lock/tables.ts"
import { FIRST_OF_PART } from "../calls.ts"
import { LETTERS } from "../runs.ts"
import type { Shut } from "./model.ts"

export enum Do {
  /** So many bytes. */
  WRITE = 1,
  /** At most so many, once. */
  READ = 2,
  /** At most so many each time, until the end. */
  DRAIN = 3,
  /** A `Shut`. */
  SHUT = 4,
  /** Nothing for so many milliseconds. The other side finds it as it is then. */
  REST = 5,
}
export type Step =
  | readonly [does: Do.WRITE | Do.READ | Do.DRAIN, bytes: number]
  | readonly [does: Do.SHUT, how: Shut]
  | readonly [does: Do.REST, ms: number]
/** One side of a connection. In the end it closes that. */
export interface Side {
  /** Its socket has `O_NONBLOCK`. It comes back after a while, and gives up after some times. */
  readonly tries: boolean
  readonly steps: readonly Step[]
}
export interface Server {
  /** It listens again at first, with a queue of this length. */
  readonly listens?: number | undefined
  /** For each connection that it accepts. */
  readonly sides: readonly Side[]
  /** Before it closes the listener it shuts that down. */
  readonly shuts?: Shut | undefined
}
/** Each connection takes two pipes, and some of them are only for the page. */
export const MOST_CONNECTIONS = (AT.pipes - K.Kept.Pipes) / 2
export interface SocketPlan extends Checked {
  /** They meet at a name, and otherwise at a port of the internet. */
  readonly isLocal: boolean
  /** What `listen` is told. */
  readonly backlog: number
  /** The listener has `O_NONBLOCK`. All servers share it, so they share this too. */
  readonly listenerTries: boolean
  readonly servers: readonly Server[]
  /** Each connects so many times, one after the other. */
  readonly clients: readonly (readonly Side[])[]
  /** Blocks that nobody has at first. A connection without one goes on with its small rings. */
  readonly free: number
  /** So many connections find pipes at the same time, as long as one side is open. The shell has the other pipes. */
  readonly connections: number
  /** The Worker of this process ends somewhere, and the page undoes what it left half done. */
  readonly ends?: number | undefined
}
/** Servers come first, then clients, and the page is last. */
export const clientOf = ({ servers }: SocketPlan, client: number): number => servers.length + client
export const pageOf = (plan: SocketPlan): number => clientOf(plan, plan.clients.length)
export const actorsOf = (plan: SocketPlan): number => pageOf(plan) + 1

/** The first row belongs to the shell that has started the others. */
export const slotOf = (actor: number): number => actor + 1
export const actorAt = (slot: number): number => slot - 1

/** What a program is about to do, and right behind it what the kernel has answered. */
export enum N {
  /** A new socket for a connection. When `a` is 1 it has `O_NONBLOCK`. */
  MAKES = 1,
  MADE,
  CONNECTS,
  CONNECTED,
  /** `a` is the same for the connection that comes. */
  ACCEPTS,
  ACCEPTED,
  /** The last `a` bytes of a write of `b`, and before them this process has written `d`. */
  WRITES,
  WROTE,
  /** At most `a` bytes. After the answer come the `RUN`s that make up what came. */
  READS,
  GOT,
  /** Its own side as `a` says, which is a `Shut`. */
  SHUTS,
  SHUT,
  /** The listener again, with a queue of `a`. */
  LISTENS,
  LISTENING,
  /** The listener is shut down, as `a` says. */
  STOPS,
  STOPPED,
  /** Its side of a connection. */
  CLOSES,
  CLOSED,
  /** The listener. */
  LEAVES,
  LEFT,
  /** Letters that count on, from writer `a`, beginning with the letter `b`, and `d` of them. */
  RUN,
  /** The process is about to end, and is over. */
  ENDS,
  GONE,
  /** Whoever still sleeps now would do so for ever. The page ends them. */
  FINISH,
  /** The page is through with ending the process of actor `a`. */
  BURIED,
}
/** What the simulator saw of the tables: in the row `a` this was `b` and is `d`. Nobody has said yet that it stays so. */
export enum Saw {
  /** What an open file is, and of which row. */
  FILE_KIND = FIRST_OF_PART,
  FILE_TARGET = FIRST_OF_PART + 1,
  /** The other side of a socket, and the pipe that brings its bytes. Each counts from 1. */
  PEER = FIRST_OF_PART + 2,
  INCOMING = FIRST_OF_PART + 3,
  PIPE_STATE = FIRST_OF_PART + 4,
  HEAD = FIRST_OF_PART + 5,
  TAIL = FIRST_OF_PART + 6,
  /** How many bytes find room there. */
  ROOM = FIRST_OF_PART + 7,
  /** 0 when nobody has the row of the socket. */
  SOCKET_STATE = FIRST_OF_PART + 8,
  /** Which Worker has this block on loan for a long write, or `NOBODY`. */
  LOAN = FIRST_OF_PART + 9,
  /** The change is made. Before that it can still be taken back. */
  COMMIT = FIRST_OF_PART + 10,
}

export const letterOf = (writer: number, count: number): number =>
  writer * LETTERS + (count % LETTERS)
