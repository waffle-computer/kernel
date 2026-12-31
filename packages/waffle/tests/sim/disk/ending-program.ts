/** Stands for a list: each process ends as the argument for its part says, or as the last one. */
import { conclude, Outcome } from "../outcome.ts"

export const Ending = { ...Outcome, SILENT: "silent", BREAKS: "breaks" } as const
export type Ending = (typeof Ending)[keyof typeof Ending]

function end(ending: Ending): void {
  if (ending === Ending.SILENT) return
  conclude(ending === Ending.BREAKS ? Outcome.COMPLETE : ending)
  // After it has said that all is well.
  if (ending === Ending.BREAKS) process.exitCode = 3
}
if (import.meta.main) {
  const [, part = "", , , ...endings] = process.argv.slice(2)
  end((endings[Number(part.split("/")[0])] ?? endings.at(-1)) as Ending)
}
