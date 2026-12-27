/** Puts together all that is seen of a system. */
import type { World } from "../../world.ts"
import { tablesOf } from "../../compared-tables.ts"
import { blocks } from "./blocks.ts"
import { FilesSeen, type Before } from "./files.ts"
import type { Look } from "./look.ts"
import { fifos, locks, lockWaits, pipes, system, tables } from "./others.ts"
import { type NameOf, ProcessesSeen } from "./processes.ts"
import { type Part, tellParts } from "./seen.ts"
import { terminals } from "./terminals.ts"
import { watchedFiles, watchers } from "./watches.ts"
import { memories, questions, workers } from "./workers.ts"

/** The parts that are told of what the disk has to hear, in a system that has one. */
export const TO_SAVE = "to save"
/** All that is neither a file nor a process, in the order in which it is told. */
const OTHERS: readonly Part[] = [
  system,
  workers,
  memories,
  questions,
  pipes,
  terminals,
  locks,
  lockWaits,
  fifos,
  watchedFiles,
  tables,
  watchers,
  blocks,
]

export interface System {
  readonly look: Look
  readonly files: FilesSeen
}
export function see(world: World, before: Before, nameOf: NameOf): System {
  const { words, at } = world
  const live = tablesOf(world)
  const files = new FilesSeen(live, before)
  const processes = new ProcessesSeen(live, files, nameOf)
  const bytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength)
  const others = tellParts({ words, bytes, at, files, processes }, OTHERS)
  const look = new Map(
    Array.from(files.all).concat(
      Array.from(files.volumes()),
      Array.from(processes.all),
      Array.from(others),
      [
        [TO_SAVE, files.toSave()],
        ["the disk", files.disk()],
      ],
    ),
  )
  return { look, files }
}
