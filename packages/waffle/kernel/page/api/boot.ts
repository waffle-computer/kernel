/** A system with a process number 1. `page/over.ts` has how it ends. */
import type { Runtime } from "../../../runtime.ts"
import type { BootOptions } from "../types/boot.ts"
import type { CommandOptions } from "../types/commands.ts"
import { snapshotCommand } from "./command-options.ts"
import { type OpenGateway, WayOut } from "./network/way-out.ts"
import type { Page } from "./page.ts"
import { sizeOf } from "./terminals/size.ts"
import type { GraphicsPrograms } from "./windows.ts"

export type BootApi = Pick<Runtime, "boot">
type Download = () => Promise<Pick<typeof import("./boot/system.ts"), "bootSystem">>
/** A build that finds the names beside the import leaves out what else the file exports. */
const download: Download = () => import("./boot/system.ts")

export function bootOf(page: Page, openGateway: OpenGateway, graphics: GraphicsPrograms): BootApi {
  return {
    boot: async (executable, options = {}) => {
      page.ending.mustGoOn()
      const size = sizeOf(options.console)
      const command = commandOf(executable, options)
      if (command.graphics) graphics.check(command.graphics)
      page.use.boot()
      const { bootSystem } = await download()
      const wayOut = new WayOut(openGateway, command.networkEgress)
      return bootSystem(page, executable, command, size, graphics, wayOut)
    },
  }
}
function commandOf(executable: string, options: BootOptions): CommandOptions {
  const { args, cwd, env, graphics, networkEgress } = options
  return snapshotCommand(executable, {
    filesystem: "runtime-root",
    args,
    cwd,
    env,
    graphics,
    networkEgress,
  })
}
