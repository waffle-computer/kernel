/** Makes the calls, and compares each answer and the table after it with what the books say. */
import {
  GroupRow,
  GroupRowKind,
  GroupsHead,
  MemberField,
  PAGE_BYTES,
  Pinned,
  STRIDE_BYTES,
  UNIT_BYTES,
} from "../../../../kernel/core/memory-groups.ts"
import { Errno, MemoryState } from "../../../../kernel/core-ts/combined/kernel/layout.ts"
import { M, MAX_MEMORIES, P } from "../../core.ts"
import { type Area, Books, type Publication, type Range } from "./books.ts"
import { brokenTable, endOf, limitOf, memoryWord, partsOf, rowsOf } from "./table.ts"
import { halvesOf, isDone, MEMBERS, workerOf, type Workers } from "./workers.ts"

const Kind = GroupRowKind
/** So large is each memory: three strides and a half. */
export const MEMORY_PAGES = 224
const upTo = (value: number, step: number): number => Math.ceil(value / step) * step
const isPossible = (bytes: number, align: number): boolean =>
  bytes > 0 && bytes < 2 ** 31 && Number.isInteger(Math.log2(align)) && align <= PAGE_BYTES

export class Play {
  readonly books = new Books()
  readonly wrong: string[] = []
  /** What was asked, for the report. */
  readonly story: string[] = []
  constructor(readonly workers: Workers) {}

  private say(what: string): void {
    this.wrong.push(`${what}, after ${this.story.slice(-12).join(", ")}`)
  }
  private equal(what: string, got: unknown, want: unknown): void {
    if (got !== want) this.say(`${what}: ${String(got)} instead of ${String(want)}`)
  }
  /** Looks at everything after a call. */
  private look(what: string, answer: number, want: number | undefined): void {
    this.story.push(`${what} = ${answer}`)
    if (want !== undefined) this.equal(what, answer, want)
    const { words } = this.workers
    for (const line of brokenTable(words)) this.say(line)
    const areas = rowsOf(words).filter(({ kind }) => kind === Kind.Area)
    this.equal("areas", areas.map(({ handle }) => handle).join(), this.handles())
    for (const { handle, at, bytes, last } of areas) {
      const known = this.books.areas.get(handle)
      if (!known) continue
      this.equal(`place of ${handle}`, `${at} ${bytes}`, `${known.at} ${known.bytes}`)
      this.equal(`pin of ${handle}`, last === Pinned.Now, known.isPinned)
    }
  }
  private handles(): string {
    const rowOf = (handle: number): number => handle % (1 << 14)
    return Array.from(this.books.areas.keys())
      .toSorted((a, b) => rowOf(a) - rowOf(b))
      .join()
  }
  private memory(slot: number): number {
    return this.books.memoryOf.get(slot)!
  }
  /** Whether a call that needs so many rows has to do without. */
  private lacksRows(memory: number, needs: number): boolean {
    const { words } = this.workers
    const rows = rowsOf(words)
    const free = rows.filter(({ kind }) => kind === Kind.Free).length
    const own = rows[memory]!.words[GroupRow.Rows]!
    return free < needs || own + needs > rows.length / 2
  }
  private lacksRoom(memory: number, bytes: number, step: number): boolean {
    const { words } = this.workers
    const { parts } = partsOf(words, memory)
    return !parts.some((part, index) => {
      const to = parts[index + 1]?.at ?? limitOf(words, memory)
      return endOf({ at: upTo(endOf(part), step), bytes }) <= to
    })
  }
  /** Why there can be no new part, or nothing. */
  private refusal(memory: number, bytes: number, step: number, rows: number): number | undefined {
    if (this.lacksRoom(memory, bytes, step)) return -Errno.NOMEM
    return this.lacksRows(memory, rows) ? -Errno.AGAIN : undefined
  }
  private takes(memory: number, range: Range): void {
    const other = this.books.taken(memory, range)
    if (other) this.say(other)
    if (range.at < PAGE_BYTES) this.say(`${range.at} is in the first page`)
  }

  // Processes

  /** A new group with this process in it. Whether there was a memory for it. */
  begin(slot: number): boolean {
    const [calls, caller] = this.workers.by(slot)
    const taken = calls.take_memory(caller, 0) || calls.add_memory(caller, MEMORY_PAGES)
    if (taken === 0) return false
    const memory = taken - 1
    this.equal("somebody else is in the memory", this.books.groups.has(memory), false)
    const answer = calls.open_group(caller)
    this.books.enter(slot, memory)
    this.look(`${slot} begins in ${memory}`, answer, 0)
    return true
  }
  join(parent: number, child: number): number {
    const [calls, caller] = this.workers.by(parent)
    const answer = calls.join_group(caller, child)
    const isMember = this.books.isMember(parent)
    const isFull = isMember && this.books.groupOf(parent).living.size >= MEMBERS
    if (isDone(answer)) this.books.enter(child, this.memory(parent))
    const want = isFull ? -Errno.AGAIN : 0
    this.look(`${child} joins ${parent}`, answer, isMember ? want : -Errno.SRCH)
    return answer
  }
  /** The program gets its pages, and a Worker of its own. */
  settle(slot: number, pages: number): number {
    const [calls, caller] = this.workers.by(slot)
    const [said, runner] = halvesOf(calls.new_runner(caller))
    this.equal("a number for a runner", said, 0)
    const want = this.pagesRefused(slot, pages)
    const answer = calls.place_pages(caller, runner, pages)
    if (isDone(answer)) {
      this.books.runners.set(slot, runner)
      this.addPages(slot, answer, pages)
    }
    this.look(`${slot} settles with ${pages}`, Math.min(answer, 0), want)
    return answer
  }
  private pagesRefused(slot: number, pages: number): number {
    if (!this.books.isMember(slot)) return -Errno.SRCH
    const memory = this.memory(slot)
    const own = this.books.ownIn(memory).reduce((sum, { bytes }) => sum + bytes / PAGE_BYTES, pages)
    if (own > this.workers.words[GroupsHead.MostMemberPages]!) return -Errno.NOMEM
    return this.refusal(memory, pages * PAGE_BYTES, PAGE_BYTES, 1) ?? 0
  }
  private addPages(slot: number, units: number, pages: number): void {
    const range = { at: units * UNIT_BYTES, bytes: pages * PAGE_BYTES }
    this.equal("the place in its page", range.at % PAGE_BYTES, 0)
    this.takes(this.memory(slot), range)
    this.books.pages.get(slot)!.push(range)
  }
  grow(slot: number, pages: number): number {
    const [calls, caller] = this.workers.by(slot)
    const want = this.pagesRefused(slot, pages)
    const answer = calls.grow_pages(caller, pages)
    if (isDone(answer)) this.addPages(slot, answer, pages)
    // One that has room behind its own pages needs no row.
    const isRight = answer === want || (isDone(answer) && want === -Errno.AGAIN)
    this.look(`${slot} grows by ${pages}`, isRight ? 0 : Math.min(answer, 0), isRight ? 0 : want)
    return answer
  }
  /** The kernel tells the Worker of this process to stop, so somebody may write for it until that has happened. */
  holdRow(slot: number): void {
    this.workers.put(slot, P.HeldBy, workerOf(slot) + 1)
  }
  over(slot: number, by = slot): void {
    const [calls, caller] = this.workers.by(by)
    const isMember = this.books.isMember(slot)
    const answer = calls.leave_group(caller, slot)
    if (isMember) this.books.over(slot)
    this.goneIfSo(slot)
    this.look(`${slot} is over`, answer, 0)
  }
  private goneIfSo(slot: number): void {
    const hasRunner = this.books.runners.has(slot)
    const isHeld = this.workers.of(slot, P.HeldBy) !== 0
    if (!this.books.isLost(slot) || hasRunner || isHeld) return
    const memory = this.memory(slot)
    this.books.gone(slot)
    if (this.books.groups.has(memory)) return
    this.equal(`state of memory ${memory}`, this.workers.stateOf(memory), MemoryState.Free)
  }
  holderGone(slot: number, by = slot): void {
    const [calls, caller] = this.workers.by(by)
    const answer = calls.holder_gone(caller, slot)
    this.goneIfSo(slot)
    this.look(`nobody holds ${slot}`, answer, 0)
  }
  runnerGone(slot: number, by = slot): void {
    const [calls, caller] = this.workers.by(by)
    const runner = this.books.runners.get(slot) ?? this.workers.of(slot, MemberField.Runner)
    this.books.runners.delete(slot)
    const answer = calls.runner_gone(caller, runner)
    this.goneIfSo(slot)
    this.look(`runner ${runner} of ${slot} is gone`, answer, 0)
  }
  /** Everybody ends, and then nothing may be left. */
  endAll(by: number): void {
    for (const slot of Array.from(this.books.memoryOf.keys())) {
      this.over(slot, by)
      this.runnerGone(slot, by)
      this.holderGone(slot, by)
    }
    this.nothingLeft()
  }
  nothingLeft(): void {
    const { words } = this.workers
    for (const { row, kind } of rowsOf(words).slice(MAX_MEMORIES))
      if (kind !== Kind.Free && kind !== Kind.Retired) this.say(`row ${row} is still ${Kind[kind]}`)
    for (let memory = 0; memory < MAX_MEMORIES; memory++)
      if (words[memoryWord(memory, M.State)] === MemoryState.Used)
        this.say(`memory ${memory} is still in use`)
  }

  // Areas

  /** What a call with this handle answers when it needs a hold of the caller. */
  private refusesHeld(slot: number, handle: number): number {
    if (!this.books.isMember(slot)) return -Errno.SRCH
    return this.areaOf(slot, handle)?.holds.has(slot) ? 0 : -Errno.BADF
  }
  private areaOf(slot: number, handle: number): Area | undefined {
    const area = this.books.areas.get(handle)
    return area?.memory === this.memory(slot) ? area : undefined
  }
  /** Its handle, or a negative errno. */
  create(slot: number, bytes: number, align = UNIT_BYTES): number {
    const [calls, caller] = this.workers.by(slot)
    const memory = this.memory(slot)
    const step = upTo(align, UNIT_BYTES)
    const isMember = this.books.isMember(slot)
    const refused = isPossible(bytes, align) ? this.refusal(memory, bytes, step, 2) : -Errno.INVAL
    const want = isMember ? refused : -Errno.SRCH
    const [place, handle] = halvesOf(calls.create_area(caller, bytes, align))
    if (isDone(place)) {
      const range = { at: place * UNIT_BYTES, bytes }
      this.equal("the place for that step", range.at % align, 0)
      this.takes(memory, range)
      const again = this.books.name(handle)
      if (again) this.say(again)
      const holds = new Map([[slot, 1]])
      this.books.areas.set(handle, { ...range, handle, memory, holds, isPinned: false })
    }
    this.look(`${slot} makes ${handle} of ${bytes}`, Math.min(place, 0), want ?? 0)
    return isDone(place) ? handle : place
  }
  private holdsMore(slot: number, area: Area): void {
    area.holds.set(slot, (area.holds.get(slot) ?? 0) + 1)
  }
  private refusesHold(slot: number, area: Area | undefined): number {
    if (!this.books.isMember(slot)) return -Errno.SRCH
    if (!area) return -Errno.BADF
    return !area.holds.has(slot) && this.lacksRows(area.memory, 1) ? -Errno.AGAIN : 0
  }
  attach(slot: number, handle: number): number {
    const [calls, caller] = this.workers.by(slot)
    const area = this.areaOf(slot, handle)
    const want = this.refusesHold(slot, area)
    const answer = calls.attach_area(caller, handle)
    if (isDone(answer) && area) {
      this.holdsMore(slot, area)
      this.equal(`the place of ${handle}`, answer * UNIT_BYTES, area.at)
    }
    this.look(`${slot} attaches ${handle}`, Math.min(answer, 0), want)
    return answer
  }
  detach(slot: number, handle: number): number {
    const [calls, caller] = this.workers.by(slot)
    const want = this.refusesHeld(slot, handle)
    const answer = calls.detach_area(caller, handle)
    const holds = this.areaOf(slot, handle)?.holds
    const held = holds?.get(slot) ?? 0
    if (held > 1) holds!.set(slot, held - 1)
    else holds?.delete(slot)
    this.books.settle()
    this.look(`${slot} detaches ${handle}`, answer, want)
    return answer
  }
  pin(slot: number, handle: number): number {
    const [calls, caller] = this.workers.by(slot)
    const area = this.areaOf(slot, handle)
    const isTwice = area?.isPinned && area.holds.has(slot)
    const want = isTwice ? -Errno.EXIST : this.refusesHeld(slot, handle)
    const answer = calls.pin_area(caller, handle)
    if (isDone(answer) && area) this.books.pin(area)
    this.look(`${slot} pins ${handle}`, answer, want)
    return answer
  }
  unpin(slot: number, handle: number): number {
    const [calls, caller] = this.workers.by(slot)
    const area = this.areaOf(slot, handle)
    const isMember = this.books.isMember(slot)
    const want = area?.isPinned ? 0 : -Errno.BADF
    const answer = calls.unpin_area(caller, handle)
    if (area && isDone(answer)) area.isPinned = false
    this.books.settle()
    this.look(`${slot} unpins ${handle}`, answer, isMember ? want : -Errno.SRCH)
    return answer
  }
  /** Its token, or a negative errno. */
  publish(slot: number, handle: number, topic = 1, meta = 0): number {
    const [calls, caller] = this.workers.by(slot)
    const area = this.areaOf(slot, handle)
    const refused = this.refusesHeld(slot, handle)
    const lacks = refused === 0 && this.lacksRows(this.memory(slot), 1)
    const want = lacks ? -Errno.AGAIN : refused
    const [answer, token] = halvesOf(calls.publish_area(caller, handle, topic, meta))
    if (isDone(answer) && area) {
      const again = this.books.name(token)
      if (again) this.say(again)
      this.books.publications.set(token, { token, area, topic, meta, owner: slot })
    }
    this.look(`${slot} publishes ${handle} as ${token}`, answer, want)
    return isDone(answer) ? token : answer
  }
  private publicationOf(slot: number, token: number): Publication | undefined {
    const publication = this.books.publications.get(token)
    return publication?.area.memory === this.memory(slot) ? publication : undefined
  }
  open(slot: number, token: number, topic = 1): number {
    const [calls, caller] = this.workers.by(slot)
    const found = this.publicationOf(slot, token)
    const publication = found?.topic === topic ? found : undefined
    const want = this.refusesHold(slot, publication?.area)
    const [answer, handle, bytes, meta] = calls.open_publication(caller, token, topic) as number[]
    if (isDone(answer!) && publication) {
      const { area } = publication
      this.holdsMore(slot, area)
      const said = [answer! * UNIT_BYTES, handle! >>> 0, bytes! >>> 0, meta! >>> 0]
      const known = [area.at, area.handle, area.bytes, publication.meta >>> 0]
      this.equal(`what ${token} is`, said.join(), known.join())
    }
    this.look(`${slot} opens ${token}`, Math.min(answer!, 0), want)
    return answer!
  }
  withdraw(slot: number, token: number): number {
    const [calls, caller] = this.workers.by(slot)
    const isMember = this.books.isMember(slot)
    const isOwn = this.publicationOf(slot, token)?.owner === slot
    const answer = calls.withdraw_area(caller, token)
    if (isOwn && isDone(answer)) this.books.publications.delete(token)
    this.books.settle()
    const want = isOwn ? 0 : -Errno.BADF
    this.look(`${slot} withdraws ${token}`, answer, isMember ? want : -Errno.SRCH)
    return answer
  }
  /** Where the parts of a process's memory are, in pages. For tests of the places. */
  placesOf(slot: number): string {
    const { parts } = partsOf(this.workers.words, this.memory(slot))
    return parts
      .slice(1)
      .map(({ kind, at, bytes }) => `${Kind[kind]} ${at / PAGE_BYTES} ${bytes / PAGE_BYTES}`)
      .join(", ")
  }
  set losses(count: number) {
    this.workers.words[GroupsHead.Losses] = count
  }
}
export const STRIDE_PAGES = STRIDE_BYTES / PAGE_BYTES
