/// <reference lib="webworker" />
/** One part of the contract test in a Worker of its own. */
import { chooseCore, fromServer } from "../../core-rust/version.ts"
import { type PartResult, runPart } from "./parts.ts"

export interface PartRequest { readonly part: string; readonly core?: string | undefined }
export type PartAnswer = PartResult | { readonly error: string }

async function answer({ part, core }: PartRequest): Promise<PartAnswer> {
  try {
    await chooseCore(core, fromServer)
    return runPart(part)
  } catch (error) {
    return { error: String((error as Error).stack ?? error) }
  }
}
addEventListener("message", ({ data }: MessageEvent<PartRequest>) => void answer(data).then((result) => postMessage(result)))
