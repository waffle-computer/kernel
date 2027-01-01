/** Files in a run that hasn't begun. */
import { Open } from "../../../kernel/abi/wire.ts"
import { OpenHow, Step } from "../../../kernel/core/shared-numbers.ts"
import { Access } from "../../../kernel/tables/layout.ts"
import { AT_POSITION, stagePath } from "../rust/program.ts"
import { SceneInRust } from "../rust/scene.ts"
import { needed, type WasmAlone } from "../threads.ts"
import type { Scene } from "./scene.ts"

const MODE = 0o755
const BOTH_WAYS = Access.Read | Access.Write

export interface FileScene extends Scene {
  /** An open file of its own, with the lowest descriptor that is free. Makes the file when it isn't there. */
  open(slot: number, path: string): number
  /** So few bytes that one call writes them. */
  write(slot: number, fd: number, bytes: Uint8Array): void
}
export class FileSceneInRust extends SceneInRust implements FileScene {
  open(slot: number, path: string): number {
    const { calls, core } = this
    const bytes = stagePath(core, path)
    const how = BOTH_WAYS | OpenHow.FOLLOW
    return this.works(calls.open_staged(core.caller(slot), Open.CREAT, how, MODE, bytes))
  }
  write(slot: number, fd: number, bytes: Uint8Array): void {
    const { calls, core } = this
    core.stage.set(bytes)
    const caller = core.caller(slot)
    const count = this.done(calls.write(caller, fd, AT_POSITION, bytes.length, Step.WHOLE))
    if (count !== bytes.length) throw new Error("no room for a file")
  }
}
export const fileSceneOf = (worker: number, alone: WasmAlone | undefined): FileScene =>
  new FileSceneInRust(worker, needed(alone))
