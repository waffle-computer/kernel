/// <reference lib="webworker" />
/** A Worker whose programs have terminals, and that a test can cut off from the network and from more Workers. */
import "./silence.ts"
import "../terminals/worker.ts"
import "../late/worker.ts"
import { ops } from "../combined/worker.ts"

const { fetch: download, Worker: Real } = globalThis
class Refused {
  constructor() {
    throw new Error("no more Workers, says the test")
  }
}
Object.assign(ops, {
  /** Neither the network answers any more nor the compiler: a Worker makes the second module of some programs itself. */
  async cutOff(): Promise<void> {
    globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof download
    WebAssembly.compile = () => new Promise(() => {})
  },
  async refuseWorkers(isRefused: boolean): Promise<void> {
    globalThis.Worker = isRefused ? (Refused as unknown as typeof Real) : Real
  },
})
