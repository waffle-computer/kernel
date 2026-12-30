/** The recorded histories are independent. The examples before them share one answer group. */
import { Core } from "./builds.ts"
import { positiveCount } from "./counts.ts"
import { PART } from "./refusal-cases.ts"

export const MAKING = "making"
export const RECORDED = 40
const PER_PART = 20
export const EXAMPLES = "start"
interface Seeds {
  readonly first: number
  readonly count: number
}
interface Stops {
  readonly durable: boolean
  readonly continues: boolean
}
type Block = typeof EXAMPLES | Seeds | Stops

const groups = new Map<string, Block>()
groups.set(EXAMPLES, EXAMPLES)
for (let first = 1; first <= RECORDED; first += PER_PART) {
  const last = Math.min(first + PER_PART - 1, RECORDED)
  groups.set(`seeds-${first}-${last}`, { first, count: last - first + 1 })
}
const interruptions = new Map([
  ["end-memory", { durable: false, continues: false }],
  ["end-disk", { durable: true, continues: false }],
  ["continue-memory", { durable: false, continues: true }],
  ["continue-disk", { durable: true, continues: true }],
])
for (const [name, block] of interruptions) groups.set(name, block)
export const makingParts = Array.from(groups.keys())

/** The suite selects one block. A direct run keeps its examples, seed range and all applicable stops. */
export function makingBlocks(args: readonly string[], core: Core): readonly Block[] {
  const [option, value] = args
  const checked = core === Core.CHECKED
  if (option === PART) {
    const name = value ?? ""
    const block = groups.get(name)
    if (!block || args.length !== 2 || (!checked && interruptions.has(name)))
      throw new Error(`Unknown making part for ${core}: ${value}`)
    return [block]
  }
  const count = positiveCount(option ?? RECORDED, "seed count")
  const first = positiveCount(value ?? 1, "first seed")
  if (!Number.isSafeInteger(first + (count - 1))) throw new Error("invalid last seed")
  const blocks: Block[] = [EXAMPLES, { first, count }]
  if (checked) blocks.push(...interruptions.values())
  return blocks
}
