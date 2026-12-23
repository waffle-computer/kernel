/** Finds the computer on which a part runs its cases. */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { PageMachine } from "../hosts/in-page.ts"
import type { Machine } from "../hosts/machine.ts"
import { programsFrom } from "../hosts/programs.ts"
import { Engine, Kernel } from "./names.ts"
import { TestPage } from "./page.ts"
import { PACKAGE, programFile, releasedPrograms } from "./places.ts"
import { planned } from "./plan.ts"
import { siteOf } from "./sites.ts"
import type { TestRun } from "./test-run.ts"

/** The global of `today-page.ts` and `new-page.ts`. */
const READY = "waffleTests"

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
  return kernel === Kernel.New ? newInBun(run) : todayInBun(run)
}
const programsOf = ({ plan }: TestRun) =>
  programsFrom(async (name) => Bun.file(await programFile(plan, name)).arrayBuffer())

async function newInBun(run: TestRun): Promise<Machine> {
  const { NewInBun } = await import("../hosts/new-bun.ts")
  const released = await releasedPrograms()
  const made = planned.programs(run.plan.folder)
  const placeOf = (name: string): string =>
    existsSync(join(made, name)) ? join(made, name) : join(released, name)
  return new NewInBun(programsOf(run), (id) => placeOf(`${id}.wasm`))
}
async function todayInBun(run: TestRun): Promise<Machine> {
  const { TodayMachine } = await import("../hosts/today.ts")
  const worker = (name: string): URL => Bun.pathToFileURL(join(PACKAGE, "browser", name))
  return new TodayMachine(programsOf(run), {
    workers: { fs: worker("fs-worker.ts"), processOwner: worker("process-owner-worker.ts") },
    filesystem: { storage: "memory" },
  })
}
