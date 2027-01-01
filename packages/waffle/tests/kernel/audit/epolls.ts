import { F, FILE_BASE } from "../../../kernel/tables/layout.ts"
import { MAX_FILES, ModuleRows } from "../core.ts"
import type { KernelTables } from "./processes.ts"

const {
  Epoll: E,
  EPOLL_BASE,
  Link,
  LINKS,
  MAX_EPOLLS,
  MAX_WATCHES,
  Watch: W,
  WATCH_BASE,
} = ModuleRows
const rowOf = (epoll: number): number => EPOLL_BASE + epoll * E.WORDS
const watchAt = (watch: number): number => WATCH_BASE + (watch - 1) * W.WORDS

/** How many there are, also those that no open file stands for. */
export function epollsIn({ words }: Pick<KernelTables, "words">): number {
  let count = 0
  for (let epoll = 0; epoll < MAX_EPOLLS; epoll++) if (words[rowOf(epoll) + E.State]) count++
  return count
}

/** The link to a watch is either the list head or the previous watch's link on that same list. */
function pointsTo(words: Int32Array, at: number, head: number): number {
  const previous = words[at + Link.Previous]!
  if (!previous) return head
  const first = watchAt(previous) + W.Links
  const link = words[first + Link.Head] === head ? first : first + Link.WORDS
  return link + Link.Next
}

function checkReady(words: Int32Array, epoll: number, wrong: string[]): void {
  const row = rowOf(epoll)
  let last = 0
  let seen = 0
  for (
    let watch = words[row + E.FirstReady]!;
    watch;
    watch = words[watchAt(watch) + W.NextReady]!
  ) {
    if (++seen > MAX_WATCHES) {
      wrong.push(`epoll ${epoll} has a cyclic ready list`)
      return
    }
    const at = watchAt(watch)
    if (words[at + W.PreviousReady] !== last || !words[at + W.IsReady])
      wrong.push(`epoll ${epoll} has a broken list`)
    last = watch
  }
  if (words[row + E.LastReady] !== last) wrong.push(`epoll ${epoll} ends in the wrong place`)
}

/** A file that closes looks for as many watches as it counts. One that counts too few would leave the others behind. */
function checkFiles(words: Int32Array, counts: Int32Array, wrong: string[]): void {
  for (let file = 0; file < MAX_FILES; file++) {
    const row = FILE_BASE + file * F.WORDS
    if (words[row + F.Kind] && words[row + F.Watches] !== counts[file])
      wrong.push(`file ${file} counts ${words[row + F.Watches]} of ${counts[file]} watches`)
  }
}

export function auditEpolls({ words }: KernelTables): string[] {
  const wrong: string[] = []
  const counts = new Int32Array(MAX_EPOLLS)
  const onFiles = new Int32Array(MAX_FILES)
  for (let watch = 1; watch <= MAX_WATCHES; watch++) {
    const row = watchAt(watch)
    if (!words[row + W.Epoll]) continue
    const epoll = words[row + W.Epoll]! - 1
    counts[epoll]!++
    if (!words[rowOf(epoll) + E.State]) wrong.push(`watch ${watch} of a closed epoll`)
    const file = words[row + W.File]!
    onFiles[file]!++
    if (!words[FILE_BASE + file * F.WORDS + F.Kind]) wrong.push(`watch ${watch} on a closed file`)
    for (let link = 0; link < LINKS; link++) {
      const at = row + W.Links + link * Link.WORDS
      const head = words[at + Link.Head]!
      if (head && words[pointsTo(words, at, head)] !== watch)
        wrong.push(`watch ${watch} is not on its list`)
    }
  }
  for (let epoll = 0; epoll < MAX_EPOLLS; epoll++) {
    const row = rowOf(epoll)
    if (!words[row + E.State]) continue
    if (words[row + E.Count] !== counts[epoll])
      wrong.push(`epoll ${epoll} counts ${words[row + E.Count]} of ${counts[epoll]}`)
    checkReady(words, epoll, wrong)
  }
  checkFiles(words, onFiles, wrong)
  return wrong
}
