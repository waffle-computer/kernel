import type { OwnedResult } from "../../scripts/owned-command.ts"

/** What a captured command printed, and the command, so a failure can name it. */
export interface CapturedResult extends OwnedResult {
  readonly command: readonly string[]
}
