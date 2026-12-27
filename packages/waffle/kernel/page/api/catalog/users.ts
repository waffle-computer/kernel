/** Who runs a program. An uninstalled one may still be running, and what it needs has to stay as long. */
import { isVfsErrnoError } from "../../../../vfs/errno.ts"
import { type Kernel, P, ProcState } from "../../../core.ts"
import { lookLater } from "../../../events/page-waits.ts"
import type { Steps } from "../../own/files/steps.ts"

/** An installed program: the files that it runs from, and the program that runs it in the end if it is a script. */
export interface Used {
  readonly paths: readonly string[]
  readonly interpreter: string | undefined
}
/** What this needs of the tables. */
export interface UserTables {
  readonly kernel: Pick<Kernel, "procHigh" | "proc"> & {
    readonly commands: Pick<Kernel["commands"], "of">
  }
  readonly steps: Pick<Steps, "look">
}
interface Running {
  readonly path: string
  readonly args: readonly string[]
}
const FIRST_LOOK_MS = 4
const LAST_LOOK_MS = 250
/** So many looks in a row have to find nobody. A program that opened its file just before that went is seen only some moments later. */
const EMPTY_LOOKS = 2
/** An interpreter gets its script among the first of its arguments. Before it are what the first lines say, and scripts that name each other. */
const FIRST_ARGUMENTS = 10

export class Users {
  /** Nothing runs any more, whatever the tables say. */
  private isOver = false

  constructor(private readonly started: UserTables) {}

  /** More paths that programs were started by and that lead to one of `paths` through links. Asked while the files are still there. */
  async otherPaths(paths: readonly string[]): Promise<readonly string[]> {
    const own = new Set(await Promise.all(paths.map((path) => this.fileAt(path))))
    own.delete(undefined)
    const names = Array.from(new Set(this.running().map(({ path }) => path)))
    const files = await Promise.all(names.map((path) => this.fileAt(path)))
    return names.filter((_, at) => files[at] !== undefined && own.has(files[at]))
  }
  /** Settles when nobody runs it. */
  async areGone(used: Used): Promise<void> {
    let ms = FIRST_LOOK_MS
    let empty = 0
    while (!this.isOver) {
      empty = this.isUsed(used) ? 0 : empty + 1
      if (empty === EMPTY_LOOKS) return
      const wait = empty > 0 ? FIRST_LOOK_MS : ms
      await new Promise<void>((resolve) => lookLater(resolve, wait))
      ms = Math.min(LAST_LOOK_MS, 2 * ms)
    }
  }
  stop(): void {
    this.isOver = true
  }

  private isUsed({ paths, interpreter }: Used): boolean {
    return this.running().some(({ path, args }) => {
      if (interpreter === undefined) return paths.includes(path)
      if (path !== interpreter) return false
      return args.slice(1, FIRST_ARGUMENTS).some((argument) => paths.includes(argument))
    })
  }
  private running(): Running[] {
    const { kernel } = this.started
    const all: Running[] = []
    for (let slot = 0; slot < kernel.procHigh; slot++) {
      const state: ProcState = kernel.proc(slot, P.State)
      if (state !== ProcState.Running && state !== ProcState.Ready) continue
      const { path, args } = kernel.commands.of(slot)
      all.push({ path, args: args.split("\0") })
    }
    return all
  }
  /** What stands for the file that this path leads to. */
  private async fileAt(path: string): Promise<string | undefined> {
    const stat = await this.started.steps.look(path, true).catch(orNothing)
    return stat && `${stat.volume}:${stat.ino}`
  }
}
/** A path that leads nowhere is nobody's. That the page can't ask at all is an error. */
function orNothing(error: unknown): undefined {
  if (!isVfsErrnoError(error)) throw error
}
