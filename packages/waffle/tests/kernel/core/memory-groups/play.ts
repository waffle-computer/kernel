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
import { SpawnHow } from "../../../../kernel/core/shared-numbers.ts"
import { WaitResult } from "../../../../kernel/tables/process.ts"
import {
  Errno,
  Futex,
  MemoryState,
  Job,
  M,
  MAX_MEMORIES,
  NONE,
  P,
  ProcState,
  Signal,
} from "../../../../kernel/tables/layout.ts"
import { type Area, Books, type Publication, type Range } from "./books.ts"
import {
  brokenTable,
  endOf,
  HOST,
  isRowFree,
  limitOf,
  memoryWord,
  partsOf,
  PROCESSES,
  rowsOf,
  slots,
} from "./table.ts"
import { BOTH, FIRST, isDone, MEMBERS, NOW, workerOf, type Workers } from "./workers.ts"

const Kind = GroupRowKind
/** So large is each memory: three strides and a half. */
export const MEMORY_PAGES = 224
/** What a program says that wakes all. */
const EVERYBODY = 2 ** 31 - 1
const upTo = (value: number, step: number): number => Math.ceil(value / step) * step
const isPossible = (bytes: number, align: number): boolean =>
  bytes > 0 && bytes < 2 ** 31 && Number.isInteger(Math.log2(align)) && align <= PAGE_BYTES

export class Play {
  readonly books = new Books()
  /** The Worker that is being buried. */
  private burying: number | undefined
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
    for (const slot of slots) this.lookAtRow(slot)
    const areas = rowsOf(words).filter(({ kind }) => kind === Kind.Area)
    this.equal("areas", areas.map(({ handle }) => handle).join(), this.handles())
    for (const { handle, at, bytes, last } of areas) {
      const known = this.books.areas.get(handle)
      if (!known) continue
      this.equal(`place of ${handle}`, `${at} ${bytes}`, `${known.at} ${known.bytes}`)
      this.equal(`pin of ${handle}`, last === Pinned.Now, known.isPinned)
    }
  }
  /** Whether the row of a process says what became of it. */
  private lookAtRow(slot: number): void {
    const { workers, books } = this
    const life = books.lives.get(slot)
    const isThere = life !== undefined && (!life.isOver || life.next !== undefined)
    const states = [
      ProcState[workers.of(slot, P.State)],
      workers.of(slot, P.HeldBy) !== 0,
      workers.of(slot, MemberField.Runner),
      workers.of(slot, P.After),
    ]
    const known = [
      ProcState[isThere ? ProcState.Running : ProcState.Free],
      life?.isHeld ?? false,
      books.runners.get(slot) ?? 0,
      life?.next === undefined ? Job.None : Job.Exec,
    ]
    this.equal(`row ${slot}`, states.join(), known.join())
    if (life?.isOver === false) this.lookAtWait(slot)
  }
  private lookAtWait(slot: number): void {
    const wait = this.books.waits.get(slot)
    const awake = wait === undefined ? Futex.None : Futex.Woken
    const want = wait?.isWoken === false ? Futex.Waiting : awake
    this.equal(`the wait of ${slot}`, Futex[this.workers.of(slot, P.Futex)], Futex[want])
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

  /** Whether its program can make a call. */
  canCall(slot: number): boolean {
    const life = this.books.lives.get(slot)
    if (!life || life.isOver || life.next !== undefined || this.books.waits.has(slot)) return false
    return !this.workers.isDead(life.worker)
  }
  /** A process that the page's agent starts. Its row, which is `slot` if that is free. */
  start(slot?: number): number {
    const row = this.spawn(HOST, 0, slot)
    this.adopt(row, slot)
    this.look(`${row} starts`, Math.min(row, 0), 0)
    return row
  }
  private spawn(parent: number, how: number, slot: number | undefined): number {
    const { workers } = this
    const [calls, caller] = workers.by(parent)
    const make = (): number => calls.spawn_child(caller, NOW, how, 0, 0, 0)
    return slot === undefined ? make() : workers.into(slot, make)
  }
  /** The Worker of its row takes the new process, or the other one if that has ended. */
  private adopt(row: number, wanted: number | undefined): void {
    const { workers, books } = this
    if (row >= PROCESSES || (wanted !== undefined && row !== wanted))
      this.say(`a new process gets row ${row}`)
    if (books.lives.has(row)) this.say(`somebody else still has row ${row}`)
    const own = workerOf(row)
    const worker = workers.isDead(own) ? BOTH.find((one) => one !== own)! : own
    workers.put(row, P.Worker, worker)
    books.begins(row, worker)
  }
  /** A new group with this process in it, which starts for that if it isn't there. Whether there was a memory for it. */
  begin(slot: number): boolean {
    if (!this.books.lives.has(slot)) this.start(slot)
    const [calls, caller] = this.workers.by(slot)
    // Its program has begun, so the memory isn't lent by its parent.
    calls.prepare_exec(caller)
    const memory = this.workers.giveMemory(slot, MEMORY_PAGES)
    if (memory < 0) return false
    this.equal("somebody else is in the memory", this.books.groups.has(memory), false)
    const answer = calls.open_group(caller)
    this.books.enter(slot, memory)
    this.look(`${slot} begins in ${memory}`, answer, 0)
    return true
  }
  /** A process starts another one that shares its memory. The row of that, or a negative errno. */
  join(parent: number, slot?: number): number {
    const { books } = this
    const isMember = books.isMember(parent)
    const isFull = isMember && books.groupOf(parent).living.size >= MEMBERS
    const answer = this.spawn(parent, SpawnHow.SHARES_MEMORY, slot)
    if (isDone(answer)) {
      this.adopt(answer, slot)
      books.enter(answer, this.memory(parent))
    }
    const want = isFull ? -Errno.AGAIN : 0
    this.look(`${answer} joins ${parent}`, Math.min(answer, 0), isMember ? want : -Errno.INVAL)
    return answer
  }
  /** The program turns out to need a memory of its own. */
  leaves(slot: number): void {
    const { books } = this
    const [calls, caller] = this.workers.by(slot)
    const answer = calls.release_memory(caller)
    books.over(slot)
    this.gone(slot)
    this.look(`${slot} leaves its group`, answer, 0)
  }
  /** The program gets its pages, and a Worker of its own. */
  settle(slot: number, pages: number): number {
    const [calls, caller] = this.workers.by(slot)
    const [said, runner] = this.workers.both(caller, calls.new_runner(caller))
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
  /** The program of this process has ended by itself. */
  over(slot: number): void {
    const [calls, caller] = this.workers.by(slot)
    const answer = calls.end(caller, 0, NOW)
    // Then the page is told that no Worker is there for its next program.
    const isWaiting = this.workers.of(slot, P.State) === ProcState.Ready
    this.ends(slot)
    this.look(`${slot} is over`, answer, Number(isWaiting))
  }
  /** Its program is to go on as another one in the Worker `next`, and has made its last call with that. */
  asksForNext(slot: number, next = workerOf(slot)): void {
    const [calls, caller] = this.workers.by(slot)
    const answer = calls.replace(caller, next, Job.Exec, NONE, 0, 0, 0, 0, 0, 0, 0)
    this.books.change(slot, { next })
    this.look(`${slot} wants to go on in ${next}`, answer, 1)
  }
  exec(slot: number, next?: number): void {
    this.asksForNext(slot, next)
    this.over(slot)
  }
  private ends(slot: number): void {
    const { books } = this
    if (books.isMember(slot)) books.over(slot)
    books.change(slot, { isOver: true })
    this.settleRow(slot)
  }
  /** When nobody can write for a program that is over, its process goes on with the next one or is gone. */
  private settleRow(slot: number): void {
    const { books, workers } = this
    const { isOver, isHeld, next } = books.lives.get(slot)!
    if (!isOver || isHeld || books.runners.has(slot)) return
    if (books.isLost(slot)) this.gone(slot)
    if (next === undefined) return void books.lives.delete(slot)
    this.equal(`the job of ${slot}`, workers.of(slot, P.Job), Job.Exec)
    books.begins(slot, this.placed(slot, next))
    this.takeJob(slot)
  }
  /**
   * Where the next program is: in the Worker that it was for, or in any other one when that is gone. Then `next` is `NONE` as soon as
   * another Worker has its number. If none is idle, the program gets one here.
   */
  private placed(slot: number, next: number): number {
    const { workers } = this
    const isGone = next === NONE || this.burying === next || workers.isDead(next)
    if (workers.of(slot, P.State) === ProcState.Ready) {
      this.equal(`${slot} waits for a Worker`, isGone, true)
      workers.take(slot, BOTH.find((worker) => !workers.isDead(worker)) ?? FIRST)
      return workers.of(slot, P.Worker)
    }
    const worker = workers.of(slot, P.Worker)
    this.equal(`${slot} is in the Worker that it was for`, worker === next, !isGone)
    return worker
  }
  /** A Worker that has stopped takes it when it is there again. */
  private takeJob(slot: number): void {
    const { workers } = this
    if (workers.isDead(workers.whereIs(slot))) return
    const [calls, caller] = workers.by(slot)
    calls.finish_job(caller)
  }
  private gone(slot: number): void {
    const memory = this.memory(slot)
    this.books.gone(slot)
    if (this.books.groups.has(memory)) return
    this.equal(`state of memory ${memory}`, this.workers.stateOf(memory), MemoryState.Free)
  }
  /** SIGKILL. Whoever wants to go on with another program doesn't then, and of one that waits for that nothing is left to end. */
  kill(slot: number): void {
    const { workers, books } = this
    const [calls, caller] = workers.by(HOST)
    const { isOver, next } = books.lives.get(slot)!
    const answer = calls.kill(caller, workers.of(slot, P.Pid), Signal.KILL)
    books.change(slot, { next: undefined })
    this.look(`${slot} is killed`, answer, 0)
    if (isOver) return
    if (next === undefined) this.isTold(slot)
    this.over(slot)
  }
  /** Its Worker sees that it was killed. */
  private isTold(slot: number): void {
    this.equal(`what ${slot} is told`, this.workers.of(slot, P.Kill), Signal.KILL)
  }
  /** The page has proof that the runner of this process has stopped. Then a program that isn't over can't go on. */
  runnerGone(slot: number): void {
    const { workers, books } = this
    const [page, caller] = workers.page
    const runner = books.runners.get(slot) ?? workers.of(slot, MemberField.Runner)
    const { isOver, next } = books.lives.get(slot)!
    books.runners.delete(slot)
    const answer = page.runner_gone(caller, runner, NOW)
    if (isOver) this.settleRow(slot)
    this.look(`runner ${runner} of ${slot} is gone`, answer, 0)
    if (isOver || next !== undefined) return
    this.isTold(slot)
    this.over(slot)
  }
  /** The page tells a Worker to stop. Its programs are over, and it may still write for them. */
  condemn(worker: number): void {
    const [page, caller] = this.workers.page
    const answer = page.condemn(caller, worker, NOW)
    for (const slot of this.livingIn(worker)) {
      this.books.change(slot, { isHeld: true })
      this.ends(slot)
    }
    this.look(`Worker ${worker} is told to stop`, answer, 0)
  }
  private livingIn(worker: number): number[] {
    return Array.from(this.books.lives)
      .filter(([, life]) => life.worker === worker && !life.isOver)
      .map(([slot]) => slot)
  }
  /** That Worker has stopped, whether or not it was told to. Another one gets its number. */
  bury(worker: number): void {
    const { workers, books } = this
    const living = this.livingIn(worker)
    this.burying = worker
    workers.repair(worker)
    const answer = workers.bury(worker)
    for (const slot of living) this.ends(slot)
    const held = Array.from(books.lives).filter(([, life]) => life.isHeld && life.worker === worker)
    for (const [slot] of held) {
      books.change(slot, { isHeld: false })
      this.settleRow(slot)
    }
    this.burying = undefined
    for (const [slot, { next }] of books.lives)
      if (next === worker) books.change(slot, { next: NONE })
    this.look(`Worker ${worker} is gone`, answer, 0)
  }
  /** Everybody ends, and then nothing may be left. */
  endAll(): void {
    const { books, workers } = this
    for (const worker of BOTH) if (workers.isDead(worker)) this.bury(worker)
    for (const slot of Array.from(books.lives.keys())) this.endOne(slot)
    this.nothingLeft()
  }
  endOne(slot: number): void {
    const { books } = this
    if (books.lives.get(slot)!.next !== undefined) this.kill(slot)
    if (books.lives.get(slot)?.isOver === false) this.over(slot)
    if (books.runners.has(slot)) this.runnerGone(slot)
  }
  nothingLeft(): void {
    const { words } = this.workers
    for (const { row, kind } of rowsOf(words).slice(MAX_MEMORIES))
      if (kind !== Kind.Free && kind !== Kind.Retired) this.say(`row ${row} is still ${Kind[kind]}`)
    for (let memory = 0; memory < MAX_MEMORIES; memory++)
      if (words[memoryWord(memory, M.State)] === MemoryState.Used)
        this.say(`memory ${memory} is still in use`)
    for (const slot of slots) if (!isRowFree(words, slot)) this.say(`nobody can have row ${slot}`)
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
    const [place, handle] = this.workers.both(caller, calls.create_area(caller, bytes, align))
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
    const [answer, token] = this.workers.both(
      caller,
      calls.publish_area(caller, handle, topic, meta),
    )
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

  // Waiting

  /** It has to `goesOn` before it waits again. A program whose wait breaks down in any other way ends. */
  waits(slot: number, address: number): void {
    const [calls, caller] = this.workers.by(slot)
    const answer = calls.enter_wait(caller, address)
    this.books.waitsFor(slot, address)
    this.look(`${slot} waits for ${address}`, answer, 0)
  }
  /** Those of its own memory that wait for this word, and nobody else. */
  wakes(slot: number, address: number, count = Infinity): number {
    const { books } = this
    const [calls, caller] = this.workers.by(slot)
    const woken = books
      .waitersIn(this.memory(slot))
      .filter(([, at]) => at === address)
      .slice(0, count)
    const answer = calls.wake_at(caller, address, Math.min(count, EVERYBODY))
    for (const [one] of woken) books.waits.set(one, { address, isWoken: true })
    this.look(`${slot} wakes ${count} at ${address}`, answer, woken.length)
    return answer
  }
  /** It looks what became of its wait, and goes on. */
  goesOn(slot: number): void {
    const [calls, caller] = this.workers.by(slot)
    const isWoken = this.books.waits.get(slot)?.isWoken === true
    const answer = calls.leave_wait(caller)
    this.books.waits.delete(slot)
    this.look(`${slot} goes on`, answer, isWoken ? WaitResult.Woken : WaitResult.Changed)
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
