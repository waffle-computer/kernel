/** Files in a run that hasn't begun, whichever core the kernel has. */
import { Open } from "../../../kernel/abi/wire.ts"
import { OpenHow, Step } from "../../../kernel/core/shared-numbers.ts"
import { Access, F, FILE_ACCESS, FileKind, NONE } from "../../../kernel/tables/layout.ts"
import { Files } from "../../kernel/core.ts"
import { OpenFlag, ROOT_INO } from "../../../kernel/tables/files.ts"
import { AT } from "../lock/tables.ts"
import { AT_POSITION, stagePath } from "../rust/program.ts"
import { SceneInRust } from "../rust/scene.ts"
import type { WasmAlone } from "../threads.ts"
import { type Scene, SceneInTypeScript } from "./scene.ts"

const MODE = 0o755
const BOTH_WAYS = Access.Read | Access.Write
/** The kernel also notes that the call would have made the file. */
const OPENED = OpenFlag.CREAT | OpenFlag.READ | OpenFlag.WRITE

export interface FileScene extends Scene {
  /** An open file of its own, with the lowest descriptor that is free. Makes the file when it isn't there. */
  open(slot: number, path: string): number
  /** So few bytes that one call writes them. */
  write(slot: number, fd: number, bytes: Uint8Array): void
}
class InTypeScript extends SceneInTypeScript implements FileScene {
  private readonly files: Files
  constructor(memory: SharedArrayBuffer, worker: number) {
    super(memory, worker)
    this.files = new Files(memory, AT, worker + 1)
    this.kernel.handles = this.files
  }
  open(slot: number, path: string): number {
    const { files, kernel } = this
    const made = this.works(files.open(ROOT_INO, path, OpenFlag.CREAT, MODE))
    const inode = files.inoOf(made)
    files.close(made)
    return kernel.update(() => {
      const file = kernel.freeFile(slot)
      const handle = files.newHandle(inode, OPENED, file + 1)
      let fd = 0
      while (kernel.file(slot, fd) !== NONE) fd++
      kernel.openAs(slot, fd, file, FileKind.Regular, handle, 0, BOTH_WAYS << FILE_ACCESS, 0)
      return fd
    })
  }
  write(slot: number, fd: number, bytes: Uint8Array): void {
    const { files, kernel } = this
    const handle = kernel.fileWord(kernel.file(slot, fd), F.Target)
    if (files.write(handle, bytes, 0) !== bytes.length) throw new Error("no room for a file")
  }
}
class InRust extends SceneInRust implements FileScene {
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
export const fileSceneOf = (
  memory: SharedArrayBuffer,
  worker: number,
  alone: WasmAlone | undefined,
): FileScene => (alone ? new InRust(worker, alone) : new InTypeScript(memory, worker))
