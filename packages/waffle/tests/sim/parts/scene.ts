/** How a run begins: with what a program or the page can do, while nobody else has a turn. */
import { P } from "../../../kernel/tables/layout.ts"
import { SceneInRust } from "../rust/scene.ts"
import { needed, type WasmAlone } from "../threads.ts"
import { rowOf } from "./tables.ts"

/** What processes of one Worker do. A process is named by its row. Whatever doesn't work ends the run. */
export interface Scene {
  /** Another process of the page. */
  host(): number
  fork(parent: number): number
  /** The number by which programs know it. */
  pidOf(slot: number): number
  /** This Worker is ready for programs. */
  begin(): void
  /** The second thread of a process begins in this Worker, which is ready and has the program with this number. Answers its row. */
  beginThread(slot: number, program: number): number
  /** Its ends have the two lowest descriptors that are free. */
  pipe(slot: number): void
  /** Nobody who has the open file behind this descriptor waits at it, as `fcntl` says it. */
  neverWaits(slot: number, fd: number): void
  /** The copy has the lowest descriptor that is free. */
  copy(slot: number, fd: number): void
  close(slot: number, fd: number): void
  /** It ends by itself. */
  end(slot: number): void
  /** Takes memory of the system for so many bytes. */
  reserve(slot: number, bytes: number): void
  /** It has a handler for this signal. */
  handles(slot: number, signal: number): void
  ignores(slot: number, signal: number): void
  /** It holds back these signals and no others. */
  holdsBack(slot: number, signals: number): void
}
export const sceneOf = (worker: number, alone: WasmAlone | undefined): Scene =>
  new SceneInRust(worker, needed(alone))

/** In which Worker a process runs. That is up to the page and the host, so no call says it. */
export function setWorkerOf(memory: SharedArrayBuffer, slot: number, worker: number): void {
  new Int32Array(memory)[rowOf(slot) + P.Worker] = worker
}
/** A process runs a program of its own, and is no longer in the memory of its parent. */
export function beginsProgram(memory: SharedArrayBuffer, slot: number): void {
  new Int32Array(memory)[rowOf(slot) + P.Executed] = 1
}
