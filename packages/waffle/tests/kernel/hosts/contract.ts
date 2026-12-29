/** One part of the contract test in this process or Worker, with one version of the core. */
import { PARTS, type PartResult, runPart } from "../../../../../lab/combined/core/parts.ts"
import type { BytesOf } from "../core.ts"
import { invalidArguments } from "../core/invalid-arguments.ts"
import { between } from "../core/between.ts"
import { Core } from "../core/builds.ts"
import { elsewhere } from "../core/elsewhere.ts"
import { noted } from "../core/noted.ts"
import { cutOff, stopped } from "../core/stopped.ts"
import { FILES } from "../core/together-files.ts"
import { SHARED } from "../core/together-shared.ts"
import { TERMINALS } from "../core/together-terminals.ts"
import { type Subject, together } from "../core/together.ts"
import { chooseCore } from "../core/version.ts"
import { walks } from "../core/walks.ts"
import { stopClock } from "../world.ts"

export interface Part {
  readonly name: string
  readonly core: Core
  readonly part: string
}
const Kind = {
  Arguments: "invalid arguments",
  Noted: "noted",
  Between: "between",
  Elsewhere: "elsewhere",
  Walks: "walks",
  Stopped: "stopped",
  CutOff: "cut-off",
  Together: "together",
  Files: "files",
  Terminals: "terminals",
  Shared: "shared",
} as const
/** What the random programs are about. */
const SUBJECTS: ReadonlyMap<string, Subject | undefined> = new Map([
  [Kind.Together, undefined],
  [Kind.Files, FILES],
  [Kind.Terminals, TERMINALS],
  [Kind.Shared, SHARED],
])
/** These take longest, so they are spread over several parts. */
const SHARES = 6
const SEEDS = 8
const STEPS = 1000
/** So many are enough for the calls of one group, and take half as long. */
const FEW_SHARES = 3
const spread = (kind: string, among = SHARES): string[] =>
  Array.from({ length: among }, (_, at) => `${kind} ${at + 1}`)
/** What each version is tried with. The build that a page gets has no place where it could be stopped. */
const TRIED: Readonly<Record<Core, readonly string[]>> = {
  [Core.TYPESCRIPT]: PARTS.concat(spread(Kind.Stopped), spread(Kind.CutOff)),
  [Core.RUST]: PARTS.filter((part) => !part.startsWith("stops")).concat(Kind.Noted, Kind.Arguments),
  [Core.CHECKED]: PARTS.concat(
    Kind.Noted,
    Kind.Arguments,
    [Kind.Stopped, Kind.CutOff, Kind.Together, Kind.Files, Kind.Terminals].flatMap((kind) =>
      spread(kind),
    ),
    spread(Kind.Shared, FEW_SHARES),
  ),
  [Core.LOADS]: spread(Kind.Elsewhere).concat(Kind.Between, Kind.Walks),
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
  if (kind !== undefined && SUBJECTS.has(kind)) {
    // It has TypeScript beside it.
    await chooseCore(Core.TYPESCRIPT, bytesOf)
    const choose = (): Promise<void> => chooseCore(core, bytesOf)
    return together(share * SEEDS + 1, SEEDS, STEPS, choose, false, SUBJECTS.get(kind))
  }
  await chooseCore(core, bytesOf)
  if (part === Kind.Arguments) return invalidArguments()
  if (kind === Kind.Noted) return noted()
  if (kind === Kind.Between) return between()
  if (kind === Kind.Elsewhere) return elsewhere(share, SHARES)
  if (kind === Kind.Walks) return walks()
  if (kind === Kind.CutOff) return cutOff(share, SHARES)
  return kind === Kind.Stopped ? stopped(share, SHARES) : runPart(part)
}
