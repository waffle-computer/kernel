/**
 * Runs a case on real Linux and compares what there is to see with the written answer. Each side has things that the other one hasn't,
 * so only what both can say is compared: what the calls answered, the files, the descriptors, and most about the processes.
 */
import type { Case } from "../case.ts"
import { changesOf } from "../look/look.ts"
import type { Task } from "../../../../kernel/worker/task/task.ts"
import { callsIn, USER_NAMES } from "../written.ts"
import { NotOnLinux } from "./call.ts"
import { lookAt } from "./look.ts"
import { LinuxSystem } from "./system.ts"

export type OnLinux =
  | { readonly lines: readonly string[] }
  /** Why no program there can do what the case does. */
  | { readonly cannot: string }

function namesOf({ program }: LinuxSystem): ReadonlyMap<Task, string> {
  const names = new Map<Task, string>()
  program.world.tasks.forEach((task, i) => names.set(task, USER_NAMES[i]!))
  program.children.forEach((child, i) => names.set(child, `child ${i + 1}`))
  return names
}
export async function runOnLinux(tried: Case, caller: string, scratch: string): Promise<OnLinux> {
  const system = await LinuxSystem.make(caller, scratch)
  try {
    system.prepare(tried)
    return { lines: await linesOf(system, tried) }
  } catch (error) {
    if (error instanceof NotOnLinux) return { cannot: error.message }
    throw error
  } finally {
    await system.close()
  }
}
async function linesOf(system: LinuxSystem, tried: Case): Promise<string[]> {
  const { program } = system
  const names = namesOf(system)
  const before = await lookAt(system, names)
  const calls = await callsIn(program, () => tried.call(program), before.files)
  const after = await lookAt(system, names)
  return calls.concat(changesOf(before.look, after.look))
}
