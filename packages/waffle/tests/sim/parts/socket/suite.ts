/** Connections of all lengths, with queues that are often full. Only for the core in Rust. */
import { join } from "node:path"
import { BLOCK_BYTES, KEPT_BLOCKS, PIPE_BUF, SMALL_PIPE_BYTES } from "../../../kernel/core.ts"
import { type Dice, ThreadProperty, type ThreadSuite } from "../../engine.ts"
import { CHANGES, checks } from "../../lock/changes.ts"
import { AT } from "../../lock/tables.ts"
import { PartProperty } from "../rules.ts"
import { SocketKnown } from "./known.ts"
import { Shut } from "./model.ts"
import {
  actorsOf,
  Do,
  MOST_CONNECTIONS,
  pageOf,
  type Server,
  type Side,
  type SocketPlan,
  type Step,
} from "./plan.ts"
import { SocketMoment, SocketProperty } from "./properties.ts"

const [MOST_SERVERS, MOST_CLIENTS, MOST_CALLS, MOST_STEPS] = [2, 3, 2, 3] as const
/** More than one step takes over the stage, so it goes through a block when it can. */
const LONG = 9000
/** Around the sizes at which a write goes in as a whole, or fills the small ring, or a block. */
const WRITES = [1, 1, 100, PIPE_BUF - 1, PIPE_BUF, PIPE_BUF + 1, LONG, BLOCK_BYTES + LONG] as const
/** None of them needs a second step. */
const READS = [1, 50, 1000, PIPE_BUF, 2 * SMALL_PIPE_BYTES] as const
/** Whoever reads to the end needs few calls, because a run has room for only so many notes. */
const DRAINS = [300, 1000, PIPE_BUF, 2 * SMALL_PIPE_BYTES] as const
const SIZES = { [Do.WRITE]: WRITES, [Do.READ]: READS, [Do.DRAIN]: DRAINS } as const
const HOWS = [Shut.READ, Shut.WRITE, Shut.BOTH] as const
/** The others come far in that time. */
const REST_MS = 3
/** Many, the last one that a pipe may have, and none. */
const FREE = [AT.blocks, KEPT_BLOCKS + 1, 0, 0] as const
const BACKLOGS = [0, 0, 1, 2] as const
const CONNECTIONS = [MOST_CONNECTIONS, MOST_CONNECTIONS, MOST_CONNECTIONS, 2, 1] as const

const list = <T>(count: number, one: () => T): T[] => Array.from({ length: count }, one)
function stepOf(dice: Dice): Step {
  const does = dice.pick([Do.WRITE, Do.WRITE, Do.READ, Do.DRAIN, Do.SHUT] as const)
  if (does === Do.SHUT) return [does, dice.pick(HOWS)]
  return [does, dice.pick(SIZES[does])]
}
/** After a `shutdown` a side often keeps its socket for a while, so that the other one meets it like that. */
function stepsOf(dice: Dice): Step[] {
  const step = stepOf(dice)
  if (step[0] !== Do.SHUT || dice.chance(0.3)) return [step]
  return [step, [Do.REST, REST_MS]]
}
const sideOf = (dice: Dice): Side => ({
  tries: dice.chance(0.25),
  steps: list(dice.between(0, MOST_STEPS), () => stepsOf(dice)).flat(),
})
const serverOf = (dice: Dice): Server => ({
  listens: dice.chance(0.2) ? dice.pick([0, 1, 2]) : undefined,
  sides: list(dice.between(0, 3), () => sideOf(dice)),
  shuts: dice.chance(0.25) ? dice.pick(HOWS) : undefined,
})
function planOf(dice: Dice): SocketPlan {
  const servers = list(dice.between(1, MOST_SERVERS), () => serverOf(dice))
  const clients = list(dice.between(1, MOST_CLIENTS), () =>
    list(dice.between(1, MOST_CALLS), () => sideOf(dice)),
  )
  const plan: SocketPlan = {
    isChecked: dice.chance(0.5),
    isLocal: dice.chance(0.5),
    backlog: dice.pick(BACKLOGS),
    listenerTries: dice.chance(0.25),
    servers,
    clients,
    free: dice.pick(FREE),
    connections: dice.pick(CONNECTIONS),
  }
  return dice.chance(0.3) ? { ...plan, ends: dice.below(pageOf(plan)) } : plan
}

function* smallerSides(sides: readonly Side[]): Generator<readonly Side[]> {
  for (const [i, side] of sides.entries()) {
    yield sides.toSpliced(i, 1)
    if (side.tries) yield sides.with(i, { ...side, tries: false })
    for (const j of side.steps.keys())
      yield sides.with(i, { ...side, steps: side.steps.toSpliced(j, 1) })
  }
}
/** Without this one, and whoever comes after it has another number. */
function without(plan: SocketPlan, actor: number, rest: Partial<SocketPlan>): SocketPlan {
  const { ends } = plan
  if (ends === undefined || ends < actor) return { ...plan, ...rest }
  return { ...plan, ...rest, ends: ends === actor ? undefined : ends - 1 }
}
function* smaller(plan: SocketPlan): Generator<SocketPlan> {
  const { servers, clients, ends } = plan
  if (ends !== undefined) yield { ...plan, ends: undefined }
  if (plan.listenerTries) yield { ...plan, listenerTries: false }
  if (plan.free < AT.blocks) yield { ...plan, free: AT.blocks }
  if (plan.connections < MOST_CONNECTIONS) yield { ...plan, connections: MOST_CONNECTIONS }
  if (servers.length > 1)
    for (const i of servers.keys()) yield without(plan, i, { servers: servers.toSpliced(i, 1) })
  for (const i of clients.keys())
    yield without(plan, servers.length + i, { clients: clients.toSpliced(i, 1) })
  for (const [i, server] of servers.entries()) {
    const withServer = (one: Server): SocketPlan => ({ ...plan, servers: servers.with(i, one) })
    if (server.listens !== undefined) yield withServer({ ...server, listens: undefined })
    if (server.shuts !== undefined) yield withServer({ ...server, shuts: undefined })
    for (const sides of smallerSides(server.sides)) yield withServer({ ...server, sides })
  }
  for (const [i, sides] of clients.entries())
    for (const fewer of smallerSides(sides)) yield { ...plan, clients: clients.with(i, fewer) }
}

export const socket: ThreadSuite<SocketPlan> = {
  name: "socket",
  program: join(import.meta.dir, "socket-program.ts"),
  always: Object.values<string>(SocketProperty).concat(
    Object.values(PartProperty),
    Object.values(ThreadProperty),
  ),
  sometimes: Object.values<string>(SocketMoment).concat(Object.values(SocketKnown)),
  mutants: [],
  changes: CHANGES,
  globals: checks,
  actors: MOST_SERVERS + MOST_CLIENTS + 1,
  length: 4000,
  limit: 400_000,
  holdups: { seeds: 0, actors: 0, odds: [0], oddsAtRisk: [0], ms: [1] },
  plan: planOf,
  actorsOf,
  mortals: ({ ends }) => (ends === undefined ? [] : [ends]),
  smaller: (plan) => Array.from(smaller(plan)),
}
