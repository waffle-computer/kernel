/// <reference lib="webworker" />
/** Does what `admitted` does for a large program, which can take half a second. Others would wait for it in a Worker that runs programs. */
import { admitted } from "./admission.ts"
import { admit } from "./admit.ts"
import type { FromAdmission, ToAdmission } from "./messages.ts"

export type { FromAdmission, ToAdmission }

onmessage = ({ data: { source, checked } }: MessageEvent<ToAdmission>) => {
  try {
    const prepared = admitted(source, admit, checked)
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
