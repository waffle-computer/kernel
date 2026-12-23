/** `second-thread.ts` for the kernels of `Neighbourhood`, which run under Bun. */
import { rewriteInterruptsOwned } from "../../packages/waffle/interrupt/rewriter-internal.ts"
import { compile } from "../combined/compile.ts"
import type { HostOptions } from "../combined/host.ts"
import { type Second, SecondThread } from "./second-thread.ts"

export const secondThread = (kind: Second, seed: number): SecondThread =>
  new SecondThread(kind, seed, () => new Worker(new URL("./second-thread-worker.ts", import.meta.url)))
/** For a kernel whose programs may have one. */
export const optionsFor = (second: SecondThread): Partial<HostOptions> => ({
  compile: second.admits((id, source, checked, signal) => compile(id, source, { admitter: async () => rewriteInterruptsOwned }, checked, signal)),
})
