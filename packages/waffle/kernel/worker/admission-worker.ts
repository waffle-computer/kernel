/// <reference lib="webworker" />
/** Does what `admitted` does for a large program, which can take half a second. Others would wait for it in a Worker that runs programs. */
import { rewriteInterruptsOwned } from "../../interrupt/rewriter-internal.ts"
import { admitted } from "./admission.ts"
import type { Prepared } from "./first-memory.ts"

export interface ToAdmission {
  readonly source: Uint8Array<ArrayBuffer>
  readonly checked: boolean
}
/** `isWrong`: the program is, and will be the next time. */
export type FromAdmission =
  | { readonly prepared: Prepared }
  | { readonly refused: string; readonly isWrong: boolean }

onmessage = ({ data: { source, checked } }: MessageEvent<ToAdmission>) => {
  try {
    const prepared = admitted(source, rewriteInterruptsOwned, checked)
    postMessage(
      { prepared } satisfies FromAdmission,
      [prepared.bytes, prepared.first.bytes].map(({ buffer }) => buffer as ArrayBuffer),
    )
  } catch (error) {
    postMessage({
      refused: String(error),
      isWrong: error instanceof WebAssembly.CompileError,
    } satisfies FromAdmission)
  }
}
