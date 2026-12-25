/** The page beside the small kernels of `../world.ts`, for what it calls in Rust. */
import type { RustCore } from "../../../kernel/core/core.ts"
import { PageCore } from "../../../kernel/core/page.ts"
import { P, PAGE_OWNER } from "../core.ts"
import { newWorker, USERS, type User, type World } from "../world.ts"

export const fail = (error: unknown): never => {
  throw error
}
/** With the instance that this world has already, which can be stopped at every step. The page may not sleep. */
export function coreOf({ kernel, files }: World): PageCore {
  kernel.mutex.mayPark = files.lock.mayPark = false
  const core = kernel.core as RustCore
  return new PageCore(kernel, core.modules, fail, () => core)
}
/** The page's objects on the tables of `world`. `step` runs at every step of what they do. */
export const pageBeside = ({ kernel, at, tasks }: World, step?: () => void): World =>
  newWorker(kernel.memory, at, PAGE_OWNER, tasks, step)
/** A process of the page, as the page makes one for each user that it acts for. */
export function pageProcess({ kernel }: World, { uid, gid }: User = USERS[0]!): number {
  const slot = kernel.createHost(PAGE_OWNER)
  if (slot < 0) throw new Error(`no row: ${slot}`)
  kernel.setProc(slot, P.Uid, uid)
  kernel.setProc(slot, P.Gid, gid)
  return slot
}
