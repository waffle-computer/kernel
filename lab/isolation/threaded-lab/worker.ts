/** A Worker whose programs may have a second thread that changes what their calls read, see `threaded-browsers.ts`. */
import { ops, own, running } from "../../combined/worker.ts"
import { type Second, SecondThread } from "../second-thread.ts"

/** Where `threaded-browsers.ts` has put `second-thread-worker.ts`. */
const WRITER = "/second-thread-worker.js"
const { compile } = own
let second: SecondThread | undefined
own.compile = (...given) => (second ? second.admits(compile) : compile)(...given)
const threadedOps = {
  /** For the programs that start from now on. */
  async secondThread(kind: Second, seed: number): Promise<void> {
    second?.end()
    second = new SecondThread(kind, seed, () => new Worker(WRITER, { type: "module" }))
  },
  keepSecret: async () => second!.keepSecret(running().host),
  leaked: async () => second!.leaked(),
  hasTried: async () => second!.hasTried,
}
Object.assign(ops, threadedOps)
