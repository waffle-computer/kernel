/**
 * The file systems that a runtime starts with: those that the page asks for, or those that programs expect on every Linux.
 * The kernel has mounted `/proc` and `/dev` by then.
 */
import {
  MountKind,
  type MountOrder,
  type MountPlan,
  type SystemKind,
} from "../../api/mounts/options.ts"
import type { Steps } from "../files/steps.ts"
import type { Mounts } from "./mounts.ts"

/** Everybody may make files in it, and take away only their own. */
const SHARED_MODE = 0o1777
const USUAL_MODE = 0o755
const SHARED_MEMORY = "/dev/shm"
const SYSTEM_KINDS: readonly SystemKind[] = [MountKind.Processes, MountKind.Devices]

interface Place {
  readonly steps: Steps
  readonly mounts: Mounts
}
/** `onError` hears of what is missing in the usual places. A start ends only when it can't have what it was asked for. */
export async function layOut(
  place: Place,
  { given }: MountPlan,
  onError: (error: unknown) => void,
): Promise<void> {
  if (!given) return layOutUsual(place, onError)
  const { mounts } = place
  const isWanted = (type: SystemKind): boolean => given.some((order) => order.type === type)
  for (const type of SYSTEM_KINDS)
    if (!isWanted(type) && (await mounts.adopt(type))) await mounts.removeAdopted(type)
  for (const order of given) {
    const kind = systemKindOf(order)
    const isThere = kind !== undefined && (await mounts.adopt(kind))
    if (!isThere) await mounts.mount(order)
  }
}
const systemKindOf = ({ type }: MountOrder): SystemKind | undefined =>
  SYSTEM_KINDS.find((kind) => kind === type)
/** Files in saved volumes can have these names. Then the runtime has one file system less, and starts all the same. */
async function layOutUsual(all: Place, onError: (error: unknown) => void): Promise<void> {
  const { mounts } = all
  const attempt = async (work: () => Promise<unknown>): Promise<void> => {
    try {
      await work()
    } catch (error) {
      onError(error)
    }
  }
  await attempt(() => mountGiven(all, "/run", USUAL_MODE))
  for (const type of SYSTEM_KINDS) await attempt(() => mounts.adopt(type))
  await attempt(() => mountGiven(all, SHARED_MEMORY, SHARED_MODE))
}
/** Programs may write in it, so its directory is theirs. */
async function mountGiven({ steps, mounts }: Place, place: string, mode: number): Promise<void> {
  const { files } = steps
  const { inRust } = files
  if (inRust) await steps.made(inRust.system.openDirectory(steps, place))
  else await steps.step(place, () => files.withoutRoom(() => files.giveDir(place)))
  const type = MountKind.Memory
  await mounts.mount({ type, place, isMade: false, mode, maxBytes: undefined })
}
