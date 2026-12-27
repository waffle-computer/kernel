/** A system with a process number 1. `page/over.ts` has how it ends. */
import type { Runtime } from "../../../runtime.ts"
import type { BootOptions } from "../types/boot.ts"
import type { CommandOptions } from "../types/commands.ts"
import { snapshotCommand } from "./command-options.ts"
import type { Page } from "./page.ts"
import { sizeOf } from "./terminals/size.ts"
import type { GraphicsPrograms } from "./windows.ts"

export type BootApi = Pick<Runtime, "boot">

export function bootOf(page: Page, graphics: GraphicsPrograms): BootApi {
  return {
    boot: async (executable, options = {}) => {
      page.ending.mustGoOn()
      const size = sizeOf(options.console)
      const command = commandOf(executable, options)
      if (command.graphics) graphics.check(command.graphics)
      page.use.boot()
      const { bootSystem } = await import("./boot/system.ts")
      return bootSystem(page, executable, command, size, graphics)
    },
  }
}
function commandOf(executable: string, options: BootOptions): CommandOptions {
  const { args, cwd, env, graphics } = options
  return snapshotCommand(executable, { filesystem: "runtime-root", args, cwd, env, graphics })
}
