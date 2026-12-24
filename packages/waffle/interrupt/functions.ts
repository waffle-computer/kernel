// Where each function of an admitted module came from: runs of output function indices with
// their source function indices. A symbol sidecar names source functions, so a frame's index
// reaches its name through this map. See docs/host-abi.md#prepared-programs.

import type { FunctionRun } from "../core/wasi/prepared-receipt.js"
export type { FunctionRun }

/** Function runs of a module rewritten at load time: its definitions, moved past the functions the
 * rewriter puts before them. */
export function shiftedFunctions(
  importedFunctions: number,
  definitions: number,
  addedFunctions: number,
): readonly FunctionRun[] {
  if (definitions === 0) return Object.freeze([])
  return Object.freeze([
    Object.freeze([importedFunctions + addedFunctions, importedFunctions, definitions] as const),
  ])
}

/** The source function of output function `index`, or undefined for a function the tool or the
 * rewriter generated. */
export function sourceFunction(runs: readonly FunctionRun[], index: number): number | undefined {
  let low = 0
  let high = runs.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (runs[middle]![0] <= index) low = middle + 1
    else high = middle
  }
  const run = runs[low - 1]
  if (!run || index - run[0] >= run[2]) return undefined
  return run[1] + index - run[0]
}
