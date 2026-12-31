/** A write waits for both ends of a file while a second thread replaces its descriptor. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Whence } from "../../../kernel/abi/wire.ts"
import { PAGE, Head } from "../../../kernel/tables/store.ts"
import { Access } from "../../../kernel/tables/layout.ts"
import { AT_CWD } from "../world.ts"
import type { atEachStep } from "./between.ts"
import { ColdFile } from "./cold-file.ts"
import { BUFFER, emptyMemory, PROGRAM_PAGES, Program } from "./program.ts"
import { onWaits, secondThread } from "./talker.ts"

const [FIRST, SECOND, THIRD] = ["/open/first", "/open/second", "/open/third"] as const
const SIZE = 40_000
const FROM = 1000
const OWNER = 0
const BOTH = (Access.Read | Access.Write) as Access
const WORD = Uint32Array.BYTES_PER_ELEMENT
const calls = {
  write: (program: Program, fd: number) => program.write(fd),
  pwrite: (program: Program, fd: number) => program.writeAt(fd, FROM),
}

/** The second and third answers each drive the other end out. Only the fourth brings both together. */
function displaceEnds(program: Program, first: ColdFile, last: ColdFile): () => number {
  return onWaits(
    { program },
    () => first.answer(),
    () => {
      first.leave()
      last.answer()
    },
    () => {
      last.leave()
      first.answer()
    },
    () => {
      first.comeBack()
      last.answer()
    },
  )
}

function coldWrite(
  eachStep: typeof atEachStep,
  how: keyof typeof calls,
  length: number,
  bad: string[],
): string {
  const name = `${how} of ${length} bytes while the cold file's row is reused`
  const h = new Hand(true)
  const { by, root, kernel } = h.world
  for (const path of [FIRST, SECOND, THIRD]) root.put(path, new Uint8Array(SIZE), 0o666)
  const own = h.open(FIRST, { write: true })
  const theirs = h.open(SECOND, { write: true })
  const [original, replacement, third] = [h.open(FIRST), h.open(SECOND), h.open(THIRD)] as const
  for (const fd of [own, theirs]) by.seek(h.task, fd, FROM, Whence.SET)
  const first = new ColdFile(h, FIRST)
  const last = new ColdFile(h, FIRST, Math.floor((FROM + length - 1) / PAGE))
  const row = kernel.file(h.task.slot, own)
  const helper = secondThread(h)
  let reused = 0
  let waited = 0
  let replacedDuringLoad = false
  let duringLoads = 0
  const replace = (other: Hand): void => {
    // The first request is published under the same lock that keeps the original file.
    replacedDuringLoad = first.isAsked || last.isAsked
    if (replacedDuringLoad) duringLoads++
    if (other.world.by.dup(helper, theirs, own, true, false) !== own) throw new Error("dup2")
  }
  const reuse = (other: Hand): void => {
    const fd = other.world.by.open(helper, AT_CWD, THIRD, true, 0, BOTH, 0, 0)
    if (fd < 0) throw new Error("third open")
    if (other.world.kernel.file(h.task.slot, fd) === row) reused++
  }
  const into = new Uint8Array(SIZE)
  const words = new Uint32Array(into.buffer)
  const read = (fd: number): void => {
    by.seek(h.task, fd, 0, Whence.SET)
    const got = by.read(h.task, fd, into)
    if (got !== SIZE) throw new Error(`${name}: fd ${fd}, ${got} bytes`)
  }
  const check = (step: number, position: (fd: number) => number): void => {
    // The tables are restored after each step, but the data blocks can still contain earlier writes.
    const word = step + 1
    const program = new Program(h, PROGRAM_PAGES, emptyMemory(PROGRAM_PAGES))
    new Uint32Array(program.bytes.buffer, BUFFER, length / WORD).fill(word)
    program.list([BUFFER, length])
    const waits = displaceEnds(program, first, last)
    const before = h.head(Head.CHANGES)
    replacedDuringLoad = false
    const errno = calls[how](program, own)
    const changes = h.head(Head.CHANGES) - before
    const where = `${name}, step ${step}`
    if (errno !== 0 || program.moved !== length || changes !== 1)
      bad.push(`${where}: errno ${errno}, ${program.moved} bytes, ${changes} changes`)
    const checkWords = (fd: number, written: boolean): void => {
      const wrong = words.findIndex(
        (value, i) =>
          (value === word) !== (written && i * WORD >= FROM && i * WORD < FROM + length),
      )
      if (wrong >= 0) bad.push(`${where}: fd ${fd}, wrong word ${wrong}`)
    }
    read(replacement)
    const replaced = words[FROM / WORD] === word
    checkWords(replacement, replaced)
    if (replacedDuringLoad && replaced)
      bad.push(`${where}: the write changed files while waiting for a page`)
    // A replacement before the request can win.
    if (replaced) {
      first.comeBack()
      last.comeBack()
    } else if (waits() === 4) waited++
    else {
      bad.push(`${where}: ${waits()} waits for the original`)
      return
    }
    read(original)
    checkWords(original, !replaced)
    read(third)
    checkWords(third, false)
    const expected = FROM + (how === "write" && replaced ? length : 0)
    if (position(theirs) !== expected) bad.push(`${where}: wrong position`)
  }
  const result = eachStep(name, h, OWNER, replace, check, reuse)
  if (!duringLoads) bad.push(`${name}: no replacement during a page load`)
  if (!reused || !waited)
    bad.push(`${name}: ${reused} reuses, ${waited} writes waited for both ends`)
  return result
}

export function coldWrites(eachStep: typeof atEachStep, bad: string[]): string[] {
  const results: string[] = []
  for (const how of ["write", "pwrite"] as const)
    for (const length of [PAGE, 20_000]) results.push(coldWrite(eachStep, how, length, bad))
  return results
}
