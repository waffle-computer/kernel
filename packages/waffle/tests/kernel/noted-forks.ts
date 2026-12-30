/** Which functions of a program are on its stack when it forks, from what the program saved there. */
import { walkArena } from "../../interrupt/arena-walk.ts"
import { extractRewindMap, type RewindMap } from "../../interrupt/rewind-map.ts"
import type { Task } from "../../kernel/worker/task/task.ts"
import { sh } from "./worker/driver.ts"
import { copiesIn } from "../../kernel/worker/fork-stack.ts"
import { arenaOf, type Image } from "../../kernel/worker/program.ts"
import { SuspendHost } from "../../kernel/worker/suspend-host.ts"
import { programCopySuffixes } from "../../../../tools/program-pack.ts"
import { bootWith } from "./check.ts"

/** The functions by their place in the program's `RewindMap.closures`. In another build they have other numbers. */
export interface Noted {
  readonly functions: Set<number>
  forks: number
}
/** A Worker that notes what each fork of this program saved. */
export function notingHost(
  name: string,
  map: RewindMap,
): { readonly Host: typeof SuspendHost; readonly noted: Noted } {
  const noted: Noted = { functions: new Set(), forks: 0 }
  const note = (image: Image): void => {
    if (image.program.name !== name) return
    noted.forks++
    const { lazyOrdinals } = walkArena(image.place.guest.bytes, arenaOf(image), map)
    for (const ordinal of lazyOrdinals) noted.functions.add(ordinal)
  }
  class NotingHost extends SuspendHost {
    protected override lend(image: Image): void {
      note(image)
      super.lend(image)
    }
    protected override copyApart(
      image: Image,
      parent: Task,
      goOn: (copy: Image, child: Task) => void,
    ): Image | undefined {
      note(image)
      return super.copyApart(image, parent, goOn)
    }
  }
  return { Host: NotingHost, noted }
}

const BASH = "bash"
export interface BashFunctions {
  /** The ones that the build found in ordinary forks, so the first file has their copies. */
  readonly usual: readonly number[]
  /** One of them that is on the stack for `x=$(...)`, and not for `(...)`. */
  readonly forSubstitution: number
}
/** Those of the released `bash` in this folder. */
export async function bashFunctions(folder: string): Promise<BashFunctions> {
  const path = `${folder}/${BASH}.wasm`
  const [program, first] = await Promise.all(
    [path, `${folder}/${BASH}${programCopySuffixes[0]}`].map((file) => Bun.file(file).bytes()),
  )
  const usual = copiesIn(await WebAssembly.compile(first!))
  const { Host, noted } = notingHost(BASH, extractRewindMap(program!))
  const row = { id: BASH, path: `/usr/bin/${BASH}`, aliases: [] }
  const host = await bootWith([row], () => path, undefined, { Host })
  const functionsOf = async (script: string): Promise<ReadonlySet<number>> => {
    noted.functions.clear()
    const { err, status } = await sh(host, script, { argv: [row.path, "-c", script] })
    if (status !== 0) throw new Error(`${script} ended with ${status}: ${err}`)
    return new Set(noted.functions)
  }
  try {
    const below = await functionsOf("(echo a); :")
    const substitution = await functionsOf("x=$(echo a); :")
    const forSubstitution = usual.find((one) => substitution.has(one) && !below.has(one))
    if (below.size === 0 || forSubstitution === undefined)
      throw new Error(`${path}: both ways to fork need the same functions`)
    return { usual, forSubstitution }
  } finally {
    host.stop()
  }
}
