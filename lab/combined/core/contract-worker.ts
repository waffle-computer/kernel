/// <reference lib="webworker" />
/** One part of the contract test in a Worker of its own. */
import { type PartResult, runPart } from "./parts.ts"

export interface PartRequest { readonly version: string; readonly part: string }
export type PartAnswer = PartResult | { readonly error: string }

addEventListener("message", async ({ data }: MessageEvent<PartRequest>) => {
  const answer: PartAnswer = await runPart(data.version, data.part).catch((error: unknown) => ({ error: String((error as Error).stack ?? error) }))
  postMessage(answer)
})
