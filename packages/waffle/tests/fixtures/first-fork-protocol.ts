import type { RuntimeFileFailure } from "../../core/control/runtime-file-error.js"

export const FORKED_CHILD_STATUS = 77

/** What one page heard about a file that failed to load. */
export interface FileFailure {
  readonly url: string
  readonly reason: RuntimeFileFailure
  readonly status: number | undefined
  readonly hasCause: boolean
}

/** One page's exit codes, in the order its programs were started, and what `onError` heard. */
export interface FirstForkReport {
  readonly codes: readonly (number | null)[]
  readonly failures: readonly FileFailure[]
}
