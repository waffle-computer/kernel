/** Starts that fail once they have their volume, for browser cases. */
import { startMachine } from "../../../../../kernel/page/own/machine.ts"
import { createRuntime, startWith } from "../../../../../kernel/page/api/start.ts"
import type { StartMachine } from "../../../../../kernel/page/api/page.ts"
import type { Runtime } from "../../../../../runtime.ts"
import { RuntimeStartupStage as Stage } from "../../../../../vfs/shared/startup-stage.ts"
import { codeOf } from "./in-page.ts"
import { inVolume } from "./tools.ts"

const PLANTED = "it fails here"
/** In Chromium the disk Worker of a page that was closed may still have the volume for two seconds. */
const PATIENT = { onBusy: "wait" } as const
/** The page asks for the machine's name first, once all Workers run. */
const startWithoutName: StartMachine = startWith(async () => ({
  startMachine: (options, onError, life, supplies) => {
    const plan = {
      ...life.plan,
      get machineId(): string {
        throw new Error(PLANTED)
      },
    }
    return startMachine(options, onError, { ...life, plan }, supplies)
  },
}))
function givenUp(volume: string): Runtime {
  const stop = new AbortController()
  const onStartupStage = (stage: Stage): void => {
    if (stage === Stage.StorageReady) stop.abort(new Error(PLANTED))
  }
  const workspaceOwnership = { ...PATIENT, signal: stop.signal }
  return createRuntime(inVolume(volume, { workspaceOwnership, onStartupStage }))
}
/** Each fails later than the one before, for the reason in `reasons`. */
const STARTS: readonly ((volume: string) => Runtime)[] = [
  givenUp,
  (volume) => createRuntime(inVolume(volume, { workspaceOwnership: PATIENT }), startWithoutName),
  (volume) =>
    createRuntime(
      inVolume(volume, {
        workspaceOwnership: PATIENT,
        filesystem: {
          mounts: [
            { at: "/", type: "diskfs" },
            { at: "/missing", type: "tmpfs" },
          ],
        },
      }),
    ),
]
export const reasons = [PLANTED, PLANTED, "ENOENT"]
/** Makes all of them, and answers why each has failed. `next` is what the page does after each. */
export async function failStarts(volume: string, next: () => Promise<void>): Promise<unknown[]> {
  const said: unknown[] = []
  for (const start of STARTS) {
    const runtime = start(volume)
    said.push(await codeOf(runtime.filesystem.ready()))
    await runtime.dispose()
    await next()
  }
  return said
}
