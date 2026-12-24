/** Tells a page how far the start of its runtime is, so that it can say why somebody has to wait. */
import type { RuntimeOptions } from "../../../../runtime.ts"
import { RuntimeStartupStage as Stage } from "../../../../vfs/shared/startup-stage.ts"
import { tell } from "../../own/callbacks.ts"

export type TellStage = (stage: Stage, detail?: unknown) => void
export interface Stages {
  readonly tellStage: TellStage
  /** Settled when the start has to wait for the volume, because somebody else has it. */
  readonly lockWaiting: Promise<void>
}

/** Says `opening` at once. Nothing more comes after `ready`, `failed` or the end of the runtime. */
export function stagesOf(
  { onStartupStage: observer }: RuntimeOptions,
  ending: AbortSignal,
): Stages {
  const waiting = Promise.withResolvers<void>()
  let isOver = false
  const tellStage: TellStage = (stage, detail) => {
    if (isOver || ending.aborted) return
    isOver = stage === Stage.Ready || stage === Stage.Failed
    if (stage === Stage.LockWaiting) waiting.resolve()
    if (observer) tell(observer, stage, detail)
  }
  tellStage(Stage.Opening)
  return { tellStage, lockWaiting: waiting.promise }
}
