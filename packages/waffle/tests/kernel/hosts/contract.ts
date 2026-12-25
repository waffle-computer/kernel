/** One part of the contract test in this process or Worker, with one version of the core. */
import { PARTS, type PartResult, runPart } from "../../../../../lab/combined/core/parts.ts"
import type { BytesOf } from "../core.ts"
import { between } from "../core/between.ts"
import { Core } from "../core/builds.ts"
import { noted } from "../core/noted.ts"
import { cutOff, stopped } from "../core/stopped.ts"
import { together } from "../core/together.ts"
import { chooseCore } from "../core/version.ts"
import { stopClock } from "../world.ts"

export interface Part {
  readonly name: string
  readonly core: Core
  readonly part: string
}
const Kind = {
  Noted: "noted",
  Between: "between",
  Stopped: "stopped",
  CutOff: "cut-off",
  Together: "together",
} as const
/** These take longest, so they are spread over several parts. */
const SHARES = 6
const SEEDS = 8
const STEPS = 1000
const spread = (kind: string): string[] =>
  Array.from({ length: SHARES }, (_, at) => `${kind} ${at + 1}`)
/** What each version is tried with. The build that a page gets has no place where it could be stopped. */
const TRIED: Readonly<Record<Core, readonly string[]>> = {
  [Core.TYPESCRIPT]: PARTS.concat(spread(Kind.Stopped), spread(Kind.CutOff)),
  [Core.RUST]: PARTS.filter((part) => !part.startsWith("stops")).concat(Kind.Noted),
  [Core.CHECKED]: PARTS.concat(
    Kind.Noted,
    spread(Kind.Stopped),
    spread(Kind.CutOff),
    spread(Kind.Together),
  ),
  [Core.LOADS]: [Kind.Between],
}
/** Those that leave no function of the module out, so in Bun they look at each of its stores too, see `store-check.ts`. */
export const seesAllStores = ({ core, part }: Part): boolean =>
  core === Core.CHECKED && (part === Kind.Noted || part.startsWith(Kind.Stopped))
export const ALL_PARTS: readonly Part[] = Object.values(Core).flatMap((core) =>
  TRIED[core].map((part) => ({ name: `${core}, ${part}`, core, part })),
)

/** `bytesOf` gets a file of the built modules. */
export async function tryPart({ core, part }: Part, bytesOf: BytesOf): Promise<PartResult> {
  stopClock()
  const [kind, number] = part.split(" ")
  const share = Number(number) - 1
  if (kind === Kind.Together) {
    // It has TypeScript beside it.
    await chooseCore(Core.TYPESCRIPT, bytesOf)
    return together(share * SEEDS + 1, SEEDS, STEPS, () => chooseCore(core, bytesOf))
  }
  await chooseCore(core, bytesOf)
  if (kind === Kind.Noted) return noted()
  if (kind === Kind.Between) return between()
  if (kind === Kind.CutOff) return cutOff(share, SHARES)
  return kind === Kind.Stopped ? stopped(share, SHARES) : runPart(part)
}
