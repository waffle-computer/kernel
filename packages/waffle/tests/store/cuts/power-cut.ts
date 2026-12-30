/** What a power cut leaves of the last flushes. */
import { PAGE } from "../../../kernel/tables/store.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { MemoryFile, SECTOR } from "../memory-file.ts"
import type { Random } from "../random.ts"
import { isContents, isRoot, type Recorder, type Write } from "../recorder.ts"

const How = {
  /** Each of them is there or isn't. */
  FLUSHES: "flushes",
  /** All but one. */
  ONE: "one",
  /** Each write is there or isn't. */
  WRITES: "writes",
  /** Also a part of a write. */
  SECTORS: "sectors",
  /** All but the root records from one of them on. */
  RECORD: "record",
  /** The same, and of the writes after the last flush only contents. */
  CONTENTS: "contents",
  /** All but some nodes. */
  NODES: "nodes",
  NODES_AND_ONE: "nodes and one",
} as const
type How = (typeof How)[keyof typeof How]
const OFTEN: readonly How[] = [
  How.FLUSHES,
  How.RECORD,
  How.RECORD,
  How.WRITES,
  How.ONE,
  How.SECTORS,
  How.CONTENTS,
  How.CONTENTS,
]
const OF_NODES: readonly How[] = [How.NODES, How.NODES, How.NODES_AND_ONE]

/** What the cut is meant for. */
export const Aim = { ANY: 0, GIVEN_UP: 1, NEW_TREE: 2 } as const
export type Aim = (typeof Aim)[keyof typeof Aim]
function howFor(random: Random, aim: Aim): How {
  if (aim === Aim.NEW_TREE) return random.one(OF_NODES)
  return aim === Aim.GIVEN_UP && random.chance(0.6) ? How.CONTENTS : random.one(OFTEN)
}

const split = ({ at, bytes }: Write, length: number): Write[] =>
  Array.from({ length: Math.ceil(bytes.length / length) }, (_, i) => ({
    at: at + i * length,
    bytes: bytes.subarray(i * length, (i + 1) * length),
  }))

export interface Written {
  readonly file: Recorder
  /** All blocks that were a node of a tree. */
  readonly nodes: ReadonlySet<number>
}
/** The disk after a cut within the writes that follow so many flushes. Only the last few of those can be missing. */
export function cutAt(
  { file, nodes }: Written,
  random: Random,
  end: number,
  aim: Aim = Aim.ANY,
): MemoryFile {
  const { steps, start } = file
  const first = Math.max(0, end - APART)
  const how = howFor(random, aim)
  const last = Array.from({ length: APART + 1 }, (_, i) => first + i)
  const kept = new Set(last.filter(() => random.chance(0.5)))
  const lost = first + random.below(end - first + 1)
  const roots = last.filter((step) => step < end && steps[step]!.some(isRoot))
  const noRoot = roots.length > 0 ? random.one(roots) : 0
  const isFlushed = (step: number): boolean => step < end || random.chance(0.5)
  const arrives: Record<How, (step: number, write: Write) => boolean> = {
    [How.FLUSHES]: (step) => kept.has(step),
    [How.ONE]: (step) => step !== lost,
    [How.WRITES]: () => random.chance(0.5),
    [How.SECTORS]: () => random.chance(0.5),
    [How.RECORD]: (step, write) => !(step >= noRoot && isRoot(write)) && isFlushed(step),
    [How.CONTENTS]: (step, write) =>
      !(step >= noRoot && isRoot(write)) && (step < end || isContents(write)),
    [How.NODES]: isFlushed,
    [How.NODES_AND_ONE]: (step) => step !== lost,
  }
  const isNode = ({ at }: Write): boolean => nodes.has(Math.floor(at / PAGE))
  const partsOf = (write: Write, step: number): readonly Write[] => {
    if (step < first) return [write]
    const isThere = arrives[how](step, write)
    if (isThere && aim === Aim.NEW_TREE && !isRoot(write) && isNode(write))
      return split(write, PAGE).filter((one) => !isNode(one) || !random.chance(0.3))
    if (isThere) return [write]
    if (how !== How.SECTORS || isRoot(write) || !random.chance(0.5)) return []
    return split(write, SECTOR).filter(() => random.chance(0.5))
  }
  const left = new MemoryFile(start)
  left.truncate(file.getSize())
  for (const [step, writes] of steps.slice(0, end + 1).entries())
    for (const one of writes.flatMap((write) => partsOf(write, step))) left.write(one.bytes, one)
  left.flush()
  return left
}
