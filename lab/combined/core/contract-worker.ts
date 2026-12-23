/// <reference lib="webworker" />
/** One part of the contract test in a Worker of its own. */
import { type PartResult, runPart } from "./parts.ts"

export interface PartRequest { readonly part: string }
export type PartAnswer = PartResult | { readonly error: string }

function answer(part: string): PartAnswer {
  try {
    return runPart(part)
  } catch (error) {
    return { error: String((error as Error).stack ?? error) }
  }
}
addEventListener("message", ({ data }: MessageEvent<PartRequest>) => postMessage(answer(data.part)))
