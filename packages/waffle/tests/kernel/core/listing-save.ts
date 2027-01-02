/** A save that makes room for a listing can itself answer the question. The next call
 * may use the very same row before the outer disk loop runs again. */
import { AREA } from "../../../kernel/core/area.ts"
import { LoadField, LOAD_ROOM, LoadState } from "../../../kernel/tables/store.ts"
import { CREATE, PAGE } from "./disk-volume.ts"
import type { Findings } from "./findings.ts"
import { ListedFolder } from "./listed-folder.ts"
import { fillAt } from "./programs.ts"
import { childOf } from "./relatives.ts"

export const AfterSave = {
  NEXT: "next",
  REMOVED: "removed",
  REWIND: "rewind",
  REUSED: "reused",
  ROOM: "room",
} as const
type AfterSave = (typeof AfterSave)[keyof typeof AfterSave]
const ROOM = AREA.STAGE_BYTES
const TAIL = 290

class Waiting extends Error {}
function waits(call: () => unknown): void {
  try {
    call()
  } catch (error) {
    if (error instanceof Waiting) return
    throw error
  }
  throw new Error("the listing didn't wait")
}
function prepare(f: Findings, count: number): ListedFolder {
  const all = new ListedFolder(f, count)
  const filler = all.h.open("/filler", CREATE)
  f.equal("save", all.disk.commit(), 0)
  all.folder.letPagesGo()
  // Enough unsaved pages for the disk to check for pending loads during putDown.
  for (let i = 0; i < 20; i++) f.equal("write", fillAt(all.h, filler, i * PAGE, PAGE), 0)
  return all
}

export function inSave(f: Findings, after: AfterSave): void {
  const start = after === AfterSave.REUSED || after === AfterSave.REWIND ? TAIL : 0
  const all = prepare(f, after === AfterSave.NEXT ? 900 : 300)
  const { h, disk, w } = all
  const { core } = all.folder.volume
  const remove = after === AfterSave.REMOVED ? all.add() : undefined
  const holder = childOf(h, h.task)
  const reading = childOf(h, h.task)
  const question = all.questionOf(reading)
  let again = reading
  let behind = 0
  let answered = false
  let repeated = false

  const consume = (): void => {
    const ready = all.another(() => {
      throw new Error("the save already answered")
    }, reading)
    const next = all.list(start, ROOM, ready)
    if (after === AfterSave.NEXT) behind = next
    if (after === AfterSave.REUSED) {
      all.kill(reading)
      childOf(h, h.task)
      again = childOf(h, h.task)
      f.equal("the slot is reused", again.slot, reading.slot)
    }
    if (after === AfterSave.ROOM) {
      // A fresh request for rows, which has to wait for its own save.
      w[question + LoadField.INODE] = 0
      w[question + LoadField.FIRST] = LOAD_ROOM
      w[question + LoadField.COUNT] = 0
      w[question + LoadField.STATE] = LoadState.ASKED
    }
    answered = true
  }
  const serve = disk.serveLoads.bind(disk)
  disk.serveLoads = (mayCommit = true) => {
    if (mayCommit || answered) return serve(mayCommit)
    f.isTrue("the reader waits", all.isAsked(reading))
    all.kill(holder)
    const result = serve(false)
    f.isTrue("answered in the save", !all.isAsked(reading))
    consume()
    return result
  }
  const take = core.takeAnswersBack.bind(core)
  core.takeAnswersBack = () => {
    // If the outer loop composes the old part a second time, issue the next request
    // just before it publishes that part. It must never be able to answer this one.
    if (answered && !repeated && after !== AfterSave.ROOM) {
      repeated = true
      if (remove) all.remove(remove)
      const reader = all.another(() => {
        throw new Waiting()
      }, again)
      waits(() => reader.readdir(all.fd, ROOM, behind))
    }
    return take()
  }
  const ask = (task: typeof holder, cookie: number): void => {
    const reader = all.another(() => {
      disk.serveLoads()
      throw new Waiting()
    }, task)
    waits(() => reader.readdir(all.fd, ROOM, cookie))
  }
  all.withNoneFree(() => {
    ask(holder, TAIL)
    f.isTrue("the holder has an answer", !all.isAsked(holder))
    ask(reading, start)
  })
  disk.serveLoads = serve
  core.takeAnswersBack = take
  f.isTrue("the save handled a request", answered)
  if (after === AfterSave.ROOM) {
    f.isTrue("the new question still waits", all.isAsked(reading))
    all.serve()
    f.equal("room", w[question + LoadField.ERRNO], 0)
    return
  }
  if (!repeated && remove) all.remove(remove)
  all.list(
    behind,
    ROOM,
    all.another(() => all.serve(), again),
  )
  f.equal("no duplicate answer", repeated, false)
}
