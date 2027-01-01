/** The parts of a program that sleeps. Pages load them too, so this knows nothing of a test's world. */
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { call, constant, DROP, type Import } from "./module.ts"

const MONOTONIC = 1
export const SLEEP: Import = {
  module: "runtime_proc",
  name: "clock_nanosleep",
  params: [I32, I32, I32, I32],
  results: [I32],
}
/** Sleeps for the time at `at`, with the import of this number. */
export const sleepFor = (at: number, sleeps: number): number[] =>
  [constant(MONOTONIC), constant(0), constant(at), constant(0), call(sleeps), DROP].flat()
export const timeOf = (seconds: bigint, ns = 0): Uint8Array =>
  new Uint8Array(new BigInt64Array([seconds, BigInt(ns)]).buffer)
