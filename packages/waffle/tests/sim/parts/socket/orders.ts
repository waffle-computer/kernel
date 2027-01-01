/** Two processes at one listener or at one connection: each goes on in the middle of the other one's calls, or one of them ends there. */
import { BLOCK_BYTES, PIPE_BUF } from "../../../../kernel/tables/layout.ts"
import type { ThreadSuite } from "../../engine.ts"
import { AT } from "../../lock/tables.ts"
import { everyEndOf } from "../every-end.ts"
import { allReach, everyTurnOf } from "../every-turn.ts"
import { Shut } from "./model.ts"
import { Do, MOST_CONNECTIONS, type Side, type SocketPlan, type Step } from "./plan.ts"
import { CLEARED, IN_VAIN, SocketMoment as Moment } from "./properties.ts"

const sideWith = (...steps: Step[]): Side => ({ tries: false, steps })
const quiet = sideWith()
const reader = sideWith([Do.DRAIN, 50])
/** More than the small ring holds. */
const LONG = 9000
/** One server and one client at a queue in which one connection fits. */
const base: SocketPlan = {
  isChecked: false,
  isLocal: true,
  backlog: 0,
  listenerTries: false,
  servers: [{ sides: [quiet] }],
  clients: [[quiet]],
  free: AT.blocks,
  connections: MOST_CONNECTIONS,
}
const [SERVER, CLIENT] = [0, 1] as const
/** The same at a name and at a port. */
const both = (more: Partial<SocketPlan>): readonly [SocketPlan, SocketPlan] => [
  { ...base, ...more },
  { ...base, ...more, isLocal: false },
]
/** The second connection has to wait for the first one to be accepted. */
const twice = [[quiet, quiet]] as const
const waiting = { ...base, servers: [{ sides: [quiet, quiet] }], clients: twice }

const [closing, closingPort] = both({ servers: [{ sides: [] }], clients: twice })
const stops = { sides: [], shuts: Shut.READ }
/** Both servers have the listener. One of them waits there when the other one shuts it down. */
const [stopping, stoppingPort] = both({ servers: [{ sides: [quiet] }, stops], clients: [] })

/** One side writes until the ring is full, and the other one closes with bytes that it has not read. */
const [cutOff, cutOffPort] = both({
  servers: [{ sides: [sideWith([Do.READ, 1])] }],
  clients: [[sideWith([Do.WRITE, LONG], [Do.DRAIN, 50])]],
  free: 0,
})
/** The other side sleeps in the middle of its write, and then hears that nobody will read the rest. */
const deaf = { ...cutOff, servers: [{ sides: [sideWith([Do.SHUT, Shut.READ])] }] }
/** With blocks a long write into an empty connection takes one of its own, and the other side goes while that is filled. */
const long = sideWith([Do.WRITE, LONG], [Do.DRAIN, 50])
const [gone, gonePort] = both({ clients: [[long]] })
const unread = { ...gone, servers: [{ sides: [sideWith([Do.SHUT, Shut.READ], [Do.REST, 3])] }] }
/** More than a block holds. The rest waits until somebody reads, or hears that nobody will. */
const huge = sideWith([Do.WRITE, BLOCK_BYTES + LONG], [Do.SHUT, Shut.WRITE])
const filled: SocketPlan = {
  ...base,
  servers: [{ sides: [sideWith([Do.DRAIN, 2 * PIPE_BUF])] }],
  clients: [[huge]],
}
const stuck = { ...filled, servers: [{ sides: [sideWith([Do.READ, 1])] }] }
/** One side says that it sends no more, and then hears what the other one still has. */
const [halfClosed, halfClosedPort] = both({
  servers: [{ sides: [sideWith([Do.DRAIN, 50], [Do.WRITE, 1])] }],
  clients: [[sideWith([Do.WRITE, 1], [Do.SHUT, Shut.WRITE], [Do.DRAIN, 50])]],
})

const lost = { servers: [{ sides: [reader, reader] }], clients: [[quiet], [quiet]], ends: CLIENT }
const [connecting, connectingPort] = both(lost)
const [accepting, acceptingPort] = both({
  servers: [{ sides: [reader] }, { sides: [reader] }],
  clients: [[quiet]],
  ends: SERVER,
})
/** One client comes when the other one has closed, and finds only pipes that this one had, with a byte that nobody has read. */
const [reusing, reusingPort] = both({
  servers: [{ sides: [quiet, reader] }],
  clients: [[quiet], [sideWith([Do.WRITE, 1])]],
  connections: 1,
  ends: CLIENT,
})
/** One connection waits for the listener and its client for bytes, and another client waits for room. */
const [leaving, leavingPort] = both({
  servers: [{ sides: [] }],
  clients: [[reader], [quiet]],
  ends: SERVER,
})
/** It goes before it has read the byte that is there, while it reads that, or later. */
const [hangingUp, hangingUpPort] = both({
  servers: [{ sides: [sideWith([Do.READ, 1])] }],
  clients: [[sideWith([Do.WRITE, 1], [Do.DRAIN, 50])]],
  ends: SERVER,
})
/** It goes before a long write, in the middle of that, or later. */
const [sending, sendingPort] = both({
  servers: [{ sides: [sideWith([Do.DRAIN, PIPE_BUF])] }],
  clients: [[sideWith([Do.WRITE, LONG])]],
  ends: CLIENT,
})
/** The others go before the one that ends. */
const LATE_MS = 2
const ENDS_LISTENER = [Moment.FULL, Moment.DROPPED, Moment.REFUSED] as const

export const socketSearchesOf = (suite: ThreadSuite<SocketPlan>) => ({
  "every-turn-of-a-connection": everyTurnOf(suite, {
    turns: allReach<SocketPlan>(both({}), Moment.EMPTY),
    first: SERVER,
    other: CLIENT,
  }),
  "every-turn-at-a-full-queue": everyTurnOf(suite, {
    turns: [
      { plan: waiting, reaches: [Moment.FULL] },
      ...allReach<SocketPlan>(
        [
          { ...waiting, servers: [{ listens: 1, sides: [] }] },
          { ...waiting, isLocal: false, servers: [{ listens: 1, sides: [] }] },
        ],
        Moment.FULL,
        Moment.LONGER,
      ),
    ],
    first: CLIENT,
    other: SERVER,
  }),
  "every-turn-of-a-listener-that-ends": everyTurnOf(suite, {
    turns: [
      ...allReach<SocketPlan>([closing, closingPort], ...ENDS_LISTENER),
      {
        plan: { ...closing, servers: [stops] },
        reaches: [...ENDS_LISTENER, Moment.STOPPED],
      },
    ],
    first: CLIENT,
    other: SERVER,
  }),
  "every-turn-of-two-at-a-listener": everyTurnOf(suite, {
    turns: allReach<SocketPlan>([stopping, stoppingPort], Moment.EMPTY, Moment.STOPPED),
    first: SERVER,
    other: CLIENT,
  }),
  "every-turn-of-a-hang-up": everyTurnOf(suite, {
    turns: allReach<SocketPlan>(
      [cutOff, cutOffPort, deaf],
      Moment.SILENT,
      Moment.CROWDED,
      Moment.RESET,
    ),
    first: SERVER,
    other: CLIENT,
  }),
  "every-turn-of-a-long-write": everyTurnOf(suite, {
    turns: [
      ...allReach<SocketPlan>(
        [gone, gonePort, unread],
        IN_VAIN,
        Moment.THROUGH_BLOCK,
        Moment.RESET,
      ),
      { plan: filled, reaches: [Moment.THROUGH_BLOCK, Moment.CROWDED] },
      { plan: stuck, reaches: [Moment.THROUGH_BLOCK, Moment.CROWDED, Moment.RESET] },
    ],
    first: SERVER,
    other: CLIENT,
  }),
  "every-turn-of-the-last-bytes": everyTurnOf(suite, {
    turns: allReach<SocketPlan>([halfClosed, halfClosedPort], Moment.SILENT, Moment.END),
    first: SERVER,
    other: CLIENT,
  }),
  "every-end-of-a-connect": everyEndOf(suite, {
    // The last client can disappear while reserving its second connection.
    plans: [connecting, connectingPort, { ...waiting, isLocal: false, ends: CLIENT }],
    mortal: CLIENT,
    first: CLIENT,
    reaches: [Moment.UNDONE],
  }),
  "every-end-of-a-connect-with-used-pipes": everyEndOf(suite, {
    plans: [reusing, reusingPort],
    mortal: CLIENT,
    first: 2,
    lateMs: LATE_MS,
    reaches: [Moment.UNDONE, CLEARED],
  }),
  "every-end-of-an-accept": everyEndOf(suite, {
    // In the last plan the client fills the queue, closes and blocks on a second connect.
    // Lose the accepting Worker at every access, including between admission and wake.
    plans: [accepting, acceptingPort, { ...waiting, isLocal: false, ends: SERVER }],
    mortal: SERVER,
    first: 2,
    reaches: [Moment.UNDONE],
  }),
  "every-end-of-a-listener": everyEndOf(suite, {
    plans: [leaving, leavingPort, { ...leavingPort, servers: [stops] }],
    mortal: SERVER,
    first: CLIENT,
    lateMs: LATE_MS,
    reaches: [Moment.UNDONE, Moment.DROPPED],
  }),
  "every-end-of-one-side": everyEndOf(suite, {
    plans: [hangingUp, hangingUpPort],
    mortal: SERVER,
    first: SERVER,
    reaches: [Moment.UNDONE, Moment.RESET],
  }),
  "every-end-of-a-long-write": everyEndOf(suite, {
    plans: [sending, sendingPort],
    mortal: CLIENT,
    first: CLIENT,
    reaches: [Moment.UNDONE, Moment.THROUGH_BLOCK],
  }),
})
