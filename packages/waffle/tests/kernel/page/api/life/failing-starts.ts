/** Starts that fail once they have their volume, for browser cases. */
import { within } from "../../../../../kernel/page/start-limit.ts"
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
/** Preparation, then one failed start and one immediate verification per failure. */
const STEP_MS = 60_000
export const failedStartLimitMs = (1 + 2 * STARTS.length) * STEP_MS
export const startStep = <T>(what: string, work: Promise<T>): Promise<T> =>
  within(work, what, { limitMs: STEP_MS })

async function failureOf(runtime: Runtime): Promise<string | undefined> {
  try {
    return await codeOf(runtime.filesystem.ready())
  } finally {
    await runtime.dispose()
  }
}

/** The time spent opening one volume never comes out of the next attempt or its check. */
export async function failStarts(volume: string, next: () => Promise<void>): Promise<unknown[]> {
  const said: unknown[] = []
  for (const [index, start] of STARTS.entries()) {
    said.push(await startStep(`failed start ${index + 1}`, failureOf(start(volume))))
    await startStep(`reopen after failed start ${index + 1}`, next())
  }
  return said
}
