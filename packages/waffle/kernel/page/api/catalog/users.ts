/** Who runs a program. An uninstalled one may still be running, and what it needs has to stay as long. */
import { type Files, type Kernel, newStat, P, ProcState, ROOT_INO } from "../../../core.ts"
import { lookLater } from "../../../events/page-waits.ts"

/** An installed program: every path of the files that it runs from, and if it is a script, every path of the program that runs it in the end. See `namesOf`. */
export interface Used {
  readonly paths: readonly string[]
  readonly interpreters: readonly string[] | undefined
}
/** What this needs of the tables. */
export interface UserTables {
  readonly kernel: Pick<Kernel, "procHigh" | "proc"> & {
    readonly commands: Pick<Kernel["commands"], "of">
  }
  readonly files: Pick<Files, "actFor" | "identityOf" | "pathNow" | "patient" | "stat">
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

  /**
   * Every path by which the tables may know a program that was started by one of `paths`. The core in Rust notes where a path leads
   * and the one in TypeScript what was asked for, which can be any link to it. Asked while the files are still there.
   */
  async namesOf(paths: readonly string[]): Promise<readonly string[]> {
    const { files } = this.started
    const rows = (await this.rowsAt(paths)).filter((row) => row !== undefined)
    const own = new Set(rows.map((row) => files.identityOf(row)))
    const straight = rows
      .map((row) => files.pathNow(row))
      .filter((path) => typeof path === "string")
    const started = Array.from(new Set(this.running().map(({ path }) => path)))
    const found = await this.rowsAt(started)
    const linked = started.filter((_, at) => {
      const row = found[at]
      return row !== undefined && own.has(files.identityOf(row))
    })
    return Array.from(new Set(paths.concat(straight, linked)))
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

  private isUsed({ paths, interpreters }: Used): boolean {
    return this.running().some(({ path, args }) => {
      if (!interpreters) return paths.includes(path)
      if (!interpreters.includes(path)) return false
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
  /** The rows of the files to which these paths lead. */
  private rowsAt(paths: readonly string[]): Promise<readonly (number | undefined)[]> {
    const { files } = this.started
    const rowAt = async (path: string): Promise<number | undefined> => {
      const stat = newStat()
      const errno = await files.patient(() => {
        files.actFor(0, 0)
        return files.stat(ROOT_INO, path, true, stat)
      })
      return errno < 0 ? undefined : stat.row
    }
    return Promise.all(paths.map(rowAt))
  }
}
