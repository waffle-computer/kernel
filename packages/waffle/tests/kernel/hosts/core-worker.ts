/// <reference lib="webworker" />
/** Tries the kernel's core in a Worker of a page, because a page itself may not wait for a lock. */
// Stop the clock before the store captures performance.now.
import "../core/still-clock.ts"
import type { Told } from "../compare/written.ts"
import type { BytesOf } from "../core.ts"
import type { Core } from "../core/builds.ts"
import { timesOf } from "../core/costs.ts"
import { type Part, tryPart } from "./contract.ts"
import { tellInRust } from "./written.ts"

/** A part of the contract test, the name of a case with a written answer, or a build whose calls are timed. */
export type CoreRequest =
  | { readonly part: Part }
  | { readonly told: string }
  | { readonly timed: Core }
/** What there is to say, and what is wrong. */
export interface CoreAnswer {
  readonly text: string
  readonly bad: readonly string[]
  /** For a case with a written answer. */
  readonly lines?: readonly string[]
  readonly ways?: Told["ways"]
  readonly beginnings?: Told["beginnings"]
}

const fromServer: BytesOf = async (path) => (await fetch(`/core/${path}`)).arrayBuffer()
async function answer(request: CoreRequest): Promise<CoreAnswer> {
  try {
    if ("timed" in request)
      return { text: JSON.stringify(await timesOf(request.timed, fromServer)), bad: [] }
    if ("part" in request) return await tryPart(request.part, fromServer)
    return await tellInRust(request.told, fromServer)
  } catch (error) {
    return { text: "", bad: [String((error as Error).stack ?? error)] }
  }
}
addEventListener("message", ({ data }: MessageEvent<CoreRequest>) => {
  void answer(data).then((result) => postMessage(result))
})
