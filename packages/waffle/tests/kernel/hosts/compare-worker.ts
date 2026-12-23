/// <reference lib="webworker" />
/** Compares one case after the other in a Worker of a page, because a page itself may not wait for a lock. */
import { fromServer } from "../../../../../lab/core-rust/version.ts"
import type { Compared } from "../compare/compare.ts"
import { compareBoth } from "./compare.ts"

export type CompareAnswer = Compared | { readonly error: string }

async function answer(name: string): Promise<CompareAnswer> {
  try {
    return await compareBoth(name, fromServer)
  } catch (error) {
    return { error: String((error as Error).stack ?? error) }
  }
}
addEventListener("message", ({ data }: MessageEvent<string>) => {
  void answer(data).then((result) => postMessage(result))
})
