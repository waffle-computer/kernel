/// <reference lib="webworker" />
/** One part of the contract test in a Worker of its own. */
import { runHard } from "../../core-rust/hard.ts"
import { chooseCore, fromServer } from "../../core-rust/version.ts"
import { type PartResult, runPart } from "./parts.ts"

export interface PartRequest { readonly part: string; readonly core?: string | undefined }
export type PartAnswer = PartResult | { readonly error: string }

async function answer({ part, core }: PartRequest): Promise<PartAnswer> {
  try {
    const choose = (): Promise<void> => chooseCore(core, fromServer)
    const hard = await runHard(part, choose)
    if (hard) return hard
    await choose()
    return runPart(part)
  } catch (error) {
    return { error: String((error as Error).stack ?? error) }
  }
}
addEventListener("message", ({ data }: MessageEvent<PartRequest>) => void answer(data).then((result) => postMessage(result)))
