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
  async cutOff(): Promise<void> {
    globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof download
  },
  async refuseWorkers(isRefused: boolean): Promise<void> {
    globalThis.Worker = isRefused ? (Refused as unknown as typeof Real) : Real
  },
})
