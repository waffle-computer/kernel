/** Who runs a program. An uninstalled one may still be running, and what it needs has to stay as long. */
import type { Files, FilesInRust } from "../../../core.ts"
import type { CommandReader } from "../../../tables/commands.ts"
import type { Tables } from "../../../tables/readers.ts"
import {
  FileType,
  newStat,
  ROOT_INO,
  Errno as StoreErrno,
  type Stat as StoreStat,
} from "../../../tables/files.ts"
import { P, ProcState } from "../../../tables/layout.ts"
import { FactsText } from "../../../core/facts.ts"
import { lookLater } from "../../../events/page-waits.ts"
import { within } from "../../own/files/paths.ts"
import { ROOT } from "../../own/files/rights.ts"

/** An installed program: every path of the files that it runs from, and if it is a script, every path of the program that runs it in the end. See `namesOf`. */
export interface Used {
  readonly paths: readonly string[]
  readonly interpreters: readonly string[] | undefined
}
/** What this needs of the tables. */
type ComparisonFiles = Pick<Files, "actFor" | "pathNow" | "patient" | "stat"> & {
  readonly inRust?: undefined
}
export interface UserTables {
  readonly kernel: Pick<Tables, "procHigh" | "proc"> & {
    readonly commands: Pick<CommandReader, "of">
  }
  readonly files:
    | ComparisonFiles
    | (Pick<Files, "patient"> & { readonly inRust: FilesInRust })
}
interface Running {
  readonly path: string
  readonly args: readonly string[]
}
/** The file to which a path leads. */
interface Goal {
  readonly identity: string
  /** One of its own names, not that of a link. */
  readonly path: string | undefined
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
    const goals = (await this.goalsAt(paths)).filter((goal) => goal !== undefined)
    const own = new Set(goals.map(({ identity }) => identity))
    const straight = goals.map(({ path }) => path).filter((path) => path !== undefined)
    const started = Array.from(new Set(this.running().map(({ path }) => path)))
    const found = await this.goalsAt(started)
    const linked = started.filter((_, at) => {
      const goal = found[at]
      return goal !== undefined && own.has(goal.identity)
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
  /**
   * The files to which these paths lead. All about one is found out in a single go of `patient`: a moment later its row can belong
   * to another file, and only there the page waits for a Worker that is changing names.
   */
  private goalsAt(paths: readonly string[]): Promise<readonly (Goal | undefined)[]> {
    const { files } = this.started
    const goalAt = async (path: string): Promise<Goal | undefined> => {
      let goal: Goal | undefined
      await files.patient(() => {
        const found = files.inRust ? goalInRust(files.inRust, path) : goalOf(files, path)
        goal = typeof found === "number" ? undefined : found
        return typeof found === "number" ? found : 0
      })
      return goal
    }
    return Promise.all(paths.map(goalAt))
  }
}
const identityOf = ({ volume, ino }: Pick<StoreStat, "volume" | "ino">): string =>
  `${volume}:${ino}`
/** As it is now. An errno when it leads nowhere. */
function goalOf(files: ComparisonFiles, path: string): Goal | number {
  const stat = newStat()
  files.actFor(ROOT, ROOT)
  const errno = files.stat(ROOT_INO, path, true, stat)
  if (errno < 0) return errno
  const name = files.pathNow(stat.row)
  return { identity: identityOf(stat), path: typeof name === "string" ? name : undefined }
}
function goalInRust(files: FilesInRust, path: string): Goal | number {
  const facts = files.look(path, { isFollowed: true, wants: FactsText.PATH })
  if (typeof facts !== "object") return files.sure(facts)
  const { stat, name, text } = facts
  if (!stat) return -StoreErrno.NOENT
  // Of a file the text says the directory.
  return {
    identity: identityOf(stat),
    path: stat.type === FileType.DIR ? text : within(text, name),
  }
}
