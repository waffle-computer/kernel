/** Finds the computer on which a part runs its cases. */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { PageMachine } from "../hosts/in-page.ts"
import type { Machine } from "../hosts/machine.ts"
import { programsFrom } from "../hosts/programs.ts"
import { Engine, Kernel } from "./names.ts"
import { TestPage } from "./page.ts"
import { releasedPrograms } from "./places.ts"
import { planned } from "./plan.ts"
import { programFile } from "./programs.ts"
import { siteOf } from "./sites.ts"
import type { TestRun } from "./test-run.ts"
import { todayInBun } from "./today.ts"

/** The global of the page of each kernel. */
export const READY = "waffleTests"

/** Only what the part uses is loaded. */
export async function machineFor(run: TestRun): Promise<Machine> {
  const { engine, kernel, folder } = run.plan
  if (engine === Engine.Linux) {
    const { LinuxMachine } = await import("../hosts/linux.ts")
    return new LinuxMachine(run.lifecycle.scratch, planned.linux(folder))
  }
  if (engine !== Engine.Bun) {
    const { evaluate } = await TestPage.open(run, siteOf(kernel), { ready: READY })
    return new PageMachine(evaluate)
  }
  return kernel === Kernel.New ? newInBun(run) : todayInBun(programsOf(run))
}
const programsOf = ({ plan }: TestRun) =>
  programsFrom(async (name) => Bun.file(await programFile(plan, name)).arrayBuffer())

async function newInBun(run: TestRun): Promise<Machine> {
  const { NewInBun } = await import("../hosts/new-bun.ts")
  const released = await releasedPrograms()
  const made = planned.programs(run.plan.folder, Kernel.New)
  const placeOf = (name: string): string =>
    existsSync(join(made, name)) ? join(made, name) : join(released, name)
  return new NewInBun(programsOf(run), (id) => placeOf(`${id}.wasm`))
}
