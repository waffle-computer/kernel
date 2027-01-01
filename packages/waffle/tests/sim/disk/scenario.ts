import { History } from "./history.ts"
import { Aims } from "./aims.ts"
import { audit } from "./audit.ts"
import { DiskCheck, DiskWitness } from "./checks.ts"
import { harmEach } from "./harm.ts"
import type { Engine, FaultKind } from "./device.ts"
import { Medium, NOTHING_SURVIVES } from "./medium.ts"
import { Model, OpKind, type Op } from "./model.ts"
import { plainFile } from "./plain-file.ts"
import { type World } from "../engine.ts"
import { pastOn } from "./left-out-commit.ts"
import { dateOf } from "./states.ts"
import { End, Tab, type Session, type Turn, type VolumeProgram } from "./tab.ts"
import { BLOCK } from "./whole-roots.ts"

export interface DiskInput {
  /** Size of the page cache. */
  readonly pages: number
  readonly engine: Engine
  /** Blocks that a file takes from the start. With few left, those that are given up are soon used again. */
  readonly filled: number
  /** Empty files that are there from the start. */
  readonly names: number
  /** Always take the first free blocks, so that those that are given up are used again at once. */
  readonly isPacked: boolean
  /** Names leave memory after every commit, as they do when there are too many. */
  readonly isForgetful: boolean
  /** In the end, harm so many saved blocks, one at a time, and look what a mount says. */
  readonly harms: number
  /** Only these requests, next to those that every input has, and only these faults. All of them without a list. */
  readonly calls: readonly OpKind[] | null
  readonly faultKinds: readonly FaultKind[] | null
  /** At most so many tabs. */
  readonly tabs: number
  /** The tabs take turns, and a turn's own tab counts from the one that would be next. */
  readonly inTurns: boolean
  /** Only these ends of a turn, the first one instead of any other. All of them without a list. */
  readonly ends: readonly End[] | null
  /** The disk does not promise anything about so many of the last flushes, and all probes try that. 0 for one that does. */
  readonly loose: number
  /** What the tabs do, one after the other. */
  readonly turns: readonly Turn[]
  /** Files in a folder that every mount begins without. They are there from the start. */
  readonly old: number
}

const PLAIN_OP: Op = {
  kind: OpKind.SYNC,
  path: "/a",
  to: "/b",
  at: 0,
  length: 0,
  fill: 0,
  ms: 0,
  busy: false,
  skip: 0,
  isCutOff: false,
}
export function op(kind: OpKind, part: Partial<Op> = {}): Op {
  return { ...PLAIN_OP, kind, ...part }
}

/** So large that no new tree is written. */
export const ONE_LOG = 1 << 22
const PLAIN_TURN: Turn = {
  tab: 0,
  checkpointAt: ONE_LOG,
  repeats: null,
  ahead: 0,
  ops: [],
  beside: [],
  hidden: [],
  hideAt: null,
  stop: null,
  sectors: 0,
  refusals: 0,
  end: End.KILL,
  survivors: NOTHING_SURVIVES,
  faults: [],
  probes: 0,
}
export function turn(ops: Turn["ops"], part: Partial<Turn> = {}): Turn {
  return { ...PLAIN_TURN, ops, ...part }
}

/** A trace has room for each object only once, so requests that are used twice become two. */
export function scenario(engine: Engine, ...turns: readonly Turn[]): DiskInput {
  const everything = { calls: null, faultKinds: null, ends: null }
  const plain = {
    pages: 256,
    filled: 0,
    names: 0,
    isPacked: false,
    isForgetful: false,
    harms: 0,
    loose: 0,
    tabs: 3,
    inTurns: false,
    old: 0,
  }
  return JSON.parse(JSON.stringify({ ...plain, ...everything, engine, turns })) as DiskInput
}

const BLOCKS_AT_ONCE = 16

/** The folder that every mount empties. */
const OLD = "/old"
/** The file that makes a volume crowded. */
export const FILLED = "/filled"
function filling({ filled: blocks, names }: DiskInput): readonly Turn[] {
  if (blocks + names === 0) return []
  const made = Array.from({ length: names }, (_, index) =>
    op(OpKind.WRITE, { path: `/file-${index}` }),
  )
  const writes = Array.from({ length: Math.ceil(blocks / BLOCKS_AT_ONCE) }, (_, index) =>
    op(OpKind.WRITE, {
      path: FILLED,
      at: index * BLOCKS_AT_ONCE * BLOCK,
      length: Math.min(BLOCKS_AT_ONCE, blocks - index * BLOCKS_AT_ONCE) * BLOCK,
    }),
  )
  return [turn(made.concat(writes, op(OpKind.SYNC)))]
}

/** So many turns come before those of the input. */
export const turnsBefore = (input: DiskInput): number => filling(input).length

/** Tabs that no input knows. */
const LAST_TABS = [100, 101] as const
const LAST_PATH = "/z"
/** After every crash the volume has to go on: it takes a change, saves it, and keeps it. */
function closing({ harms }: DiskInput): readonly Turn[] {
  const sync = op(OpKind.SYNC)
  const change = [op(OpKind.WRITE, { path: LAST_PATH, length: BLOCK }), sync]
  // The root records say that the first of these commits is saved. Of the others only the log knows.
  const more =
    harms === 0 ? [] : [0, 1].flatMap(() => [op(OpKind.CHMOD, { path: LAST_PATH }), sync])
  return [
    turn(change.concat(more), { tab: LAST_TABS[0], end: End.POWER }),
    turn([], { tab: LAST_TABS[1] }),
  ]
}

/** Requests that every input has. */
export const ALWAYS_ON: readonly OpKind[] = [OpKind.WRITE, OpKind.SYNC, OpKind.REST]

/** The turns without what this input leaves out. */
function chosen({ turns, tabs, inTurns, calls, faultKinds, ends }: DiskInput): readonly Turn[] {
  const isAsked = ({ kind }: Op): boolean =>
    calls === null || calls.includes(kind) || ALWAYS_ON.includes(kind)
  return turns.map((turn, index) => ({
    ...turn,
    tab: (inTurns ? turn.tab + index : turn.tab) % tabs,
    end: ends === null || ends.includes(turn.end) ? turn.end : ends[0]!,
    ops: turn.ops.flat().filter(isAsked),
    beside: turn.beside.filter(isAsked),
    hidden: turn.hidden.filter(isAsked),
    faults: turn.faults.filter(({ kind }) => faultKinds === null || faultKinds.includes(kind)),
  }))
}

/** One incarnation of a tab's Workers. */
export interface TabWorker {
  call(label: string, task: (program: VolumeProgram) => Promise<void>): Promise<void>
  end(): void
}
interface OpenTab {
  readonly worker: TabWorker
  tab?: Tab
}

/** Let one tab have its turn, and first look at what the file shows. */
async function take(
  program: VolumeProgram,
  open: OpenTab,
  turn: Turn,
  session: Session,
  unsaved: readonly Op[],
): Promise<void> {
  const { world, medium } = session
  const past = pastOn(medium, session)
  program.emptyOld(session.old)
  const found = audit(world, program, medium, { ...session, past })
  if (found === undefined) return
  const { version: shown } = found
  world.note(`shows state ${shown}, fsync covers ${past.confirmed}, latest was ${past.latest}`)
  if (open.tab) {
    await open.tab.comeBack(turn, past.pictureAt(shown))
    return
  }
  if (shown < past.latest) world.sometimes(DiskWitness.ROLLED_BACK)
  if (shown > past.confirmed && !medium.isSaved) world.sometimes(DiskWitness.ADOPTED)
  session.past = past
  open.tab = new Tab(session, program, turn, found)
  // A program that is started again mostly goes on where it was cut off.
  const again = turn.repeats === null ? [] : unsaved.slice(turn.repeats)
  await open.tab.open(again.concat(turn.ops.flat()))
}

async function fillOld(worker: TabWorker, session: Session): Promise<void> {
  const { medium, pages, clock, old } = session
  await worker.call("fill", async (program) => {
    const file = plainFile(medium)
    program.fillOld({ file, pages, checkpointAt: Infinity, clock }, old)
  })
  worker.end()
}
/** However often it was cut off, in the end nothing is left of it. */
async function freeOld(worker: TabWorker, session: Session): Promise<void> {
  const { world, medium, pages, clock, old } = session
  await worker.call("free", async (program) => {
    program.emptyOld(old)
    const file = plainFile(medium.copy())
    const problems = program.mount({ file, pages, checkpointAt: Infinity, clock }).freeOld()
    const which = problems.join(", ")
    world.always(DiskCheck.STATE, which === "", "an old folder does not go as a whole", which)
  })
  worker.end()
}

/** Does it say what it wants to hit? Then every write has to be of a kind that is known. */
function isAimed({ stop, hideAt, faults, hits = [], survivors }: Turn): boolean {
  const points = [stop, hideAt].concat(faults.map(({ point }) => point))
  return (
    hits.length > 0 ||
    survivors.what !== undefined ||
    points.some((point) => point !== null && "what" in point)
  )
}

export async function runScenario(
  world: World,
  start: (name: string) => TabWorker,
  input: DiskInput,
): Promise<void> {
  const { pages, engine } = input
  const model = new Model()
  // Whatever happens to its contents, all that a program sees of it is an empty folder.
  if (input.old > 0) model.madeDirectory(OLD)
  const past = new History(model.picture(), model)
  const medium = new Medium(input.loose)
  const session: Session = {
    world,
    medium,
    ...(input.turns.some(isAimed) ? { aims: new Aims(medium) } : {}),
    loose: input.loose,
    pages,
    engine,
    clock: { now: 0, ahead: 0 },
    past,
    changes: 0,
    roots: 0,
    newest: 0,
    old: input.old,
  }
  if (input.old > 0) await fillOld(start("old files"), session)
  const tabs = new Map<number, OpenTab>()
  let unsaved: readonly Op[] = []
  for (const turn of filling(input).concat(chosen(input), closing(input))) {
    const name = `tab ${turn.tab}`
    const open = tabs.get(turn.tab) ?? { worker: start(name) }
    tabs.set(turn.tab, open)
    session.newest = Math.max(session.newest, dateOf(session.clock))
    session.clock.ahead = turn.ahead
    await open.worker.call(name, (program) => take(program, open, turn, session, unsaved))
    if (open.tab && !open.tab.isOver) continue
    unsaved = open.tab?.unsaved ?? []
    const gone = turn.end === End.POWER ? Array.from(tabs) : [[turn.tab, open] as const]
    for (const [number, { worker }] of gone) {
      worker.end()
      tabs.delete(number)
    }
  }
  if (input.old > 0) await freeOld(start("end of the old files"), session)
  // What is harmed can't be told from what is gone already.
  const { past: last } = session
  if (input.harms === 0 || last.stateAt(last.latest).doubts(medium).length > 0) return
  const worker = start("harm")
  await worker.call("harm", async (program) => {
    // One call is all that the last commit has.
    harmEach(world, program, session.medium, {
      ...session,
      least: session.past.latest - 1,
      most: input.harms,
    })
  })
  worker.end()
}
