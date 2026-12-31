/** A start without a presence, for the suite `page-tabs`: it asks nobody who leads, and gets in line for the workspace by itself. */
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import type { Runtime } from "../../../../../runtime.ts"
import { codeOf } from "../life/in-page.ts"
import { inVolume } from "../life/tools.ts"

export interface Alone {
  /** The stages of its start. */
  readonly stages: readonly string[]
  /** The code of why it has failed. */
  readonly failure: string | undefined
  readonly isReady: boolean
  /** The names of the errors that no call could answer with. */
  readonly heard: readonly string[]
}
/** `onReady` gets the runtime. */
export function aloneIn(onReady: (runtime: Runtime) => void) {
  const stages: string[] = []
  const heard: string[] = []
  let failure: string | undefined
  let isReady = false
  const start = async (volume: string, onBusy: "wait" | "error"): Promise<void> => {
    const made = createRuntime(
      inVolume(volume, {
        workspaceOwnership: { onBusy },
        onStartupStage: (stage) => void stages.push(stage),
        onError: (error) => void heard.push((error as Error).name),
      }),
    )
    failure = await codeOf(made.filesystem.ready())
    if (failure !== undefined) return made.dispose()
    isReady = true
    onReady(made)
  }
  return {
    startAlone: (volume: string, onBusy: "wait" | "error"): void => void start(volume, onBusy),
    alone: (): Alone => ({ stages, failure, isReady, heard }),
    /** Another page of the site can ask then whether this one came back as it was left, which it tells under this key. */
    tellsReturn(key: string): void {
      localStorage.removeItem(key)
      addEventListener("pageshow", ({ persisted }) => localStorage.setItem(key, String(persisted)))
    },
    hasReturned: (key: string): boolean | undefined => {
      const told = localStorage.getItem(key)
      return told === null ? undefined : told === String(true)
    },
  }
}
