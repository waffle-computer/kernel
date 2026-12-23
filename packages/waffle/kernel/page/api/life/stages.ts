/** Tells a page how far the start of its runtime is, so that it can say why somebody has to wait. */
import type { RuntimeOptions } from "../../../../runtime.ts"
import { RuntimeStartupStage as Stage } from "../../../../vfs/shared/startup-stage.ts"
import { tell } from "../../own/callbacks.ts"

export type TellStage = (stage: Stage, detail?: unknown) => void

/** Says `opening` at once. Nothing more comes after `ready`, `failed` or the end of the runtime. */
export function stagesOf(
  { onStartupStage: observer }: RuntimeOptions,
  ending: AbortSignal,
): TellStage {
  let isOver = false
  const tellStage: TellStage = (stage, detail) => {
    if (!observer || isOver || ending.aborted) return
    isOver = stage === Stage.Ready || stage === Stage.Failed
    tell(observer, stage, detail)
  }
  tellStage(Stage.Opening)
  return tellStage
}
