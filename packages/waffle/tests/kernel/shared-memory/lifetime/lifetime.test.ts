/** What a program has mapped when its memory is lent, copied, sent away and given back. */
import { afterEach, expect, test } from "bun:test"
import { LEAVE } from "../../../../kernel/abi/trap.ts"
import { ENOMEM } from "../../../../kernel/abi/wire.ts"
import { MAX_MEMORY_MAPS, MemoryMap } from "../../../../kernel/core/regions.ts"
import { Busy, MapFlag, MappingCalls, Turn } from "../../../../kernel/shared-memory/calls.ts"
import { refill } from "../../../../kernel/shared-memory/lifetime/refill.ts"
import { Rows } from "../../../../kernel/shared-memory/lifetime/rows.ts"
import type { Image } from "../../../../kernel/worker/program.ts"
import { auditKernel } from "../../audit/kernel.ts"
import { afterSteps, Mishap, type RustCore } from "../../core.ts"
import { Errno, exited, Job, NONE, P, Signal, signaled, THREAD_OVER } from "../../../../kernel/tables/layout.ts"
import { type Task } from "../../../../kernel/worker/task/task.ts"
import { Waiter } from "../../../../kernel/worker/task/unfinished.ts"
import { Core, coreNamed } from "../../core/builds.ts"
import { mapAt } from "../../core/mapping-fixture.ts"
import { endProcess, setProcessWord } from "../../processes.ts"
import { pause } from "../../../../kernel/shared-memory/delivery/table.ts"
import { whenStepped } from "../../../../kernel/worker/stepped.ts"
import { SpawnHow } from "../../../../kernel/core/shared-numbers.ts"
import { ALL_STEPS_HANG_MS } from "../../scene.ts"
import { AT, begin, bytesOf, NEXT, ON_STACK, OWN, type Scene, seen } from "./staged.ts"

const inRust = (name: string, work: () => Promise<void>): void =>
  test.skipIf(coreNamed(process.env.LAB_CORE) === Core.TYPESCRIPT)(name, work, ALL_STEPS_HANG_MS)
const X = 100
const [FIRST, SECOND, THIRD] = [11, 22, 33] as const
const KILLED = signaled(Signal.KILL)
/** What a call that was cut off has noted. Not 0, which `halfOpen` says when there is nothing. */
const SOMEBODY = 7

let scene: Scene | undefined
/** Nothing that a test has begun is left: no row, no writer, no buffer and no memory. */
afterEach(async () => {
  if (!scene) return
  const { host, files } = scene
  for (let [p] = host.living(); p; [p] = host.living()) await host.ends(p.image!)
  expect(await files.drained()).toBe(0)
  expect(host.kernel.sharedHeld()).toBe(host.kernel.sharedMade())
  expect(auditKernel(host.kernel)).toEqual([])
  scene = undefined
})
const store = (image: Image, at: number, value: number): void => {
  bytesOf(image)[at] = value
}
const childOf = (image: Image): Task => image.place.seat.proc
/** The program forks, and its child goes on in the same memory. */
async function lends({ host }: Scene, image: Image): Promise<Task> {
  await host.goes(image)
  host.forks(image)
  await host.comes(image)
  return childOf(image)
}
/** Rows that belong to nobody take all places that are left but `free`. Answers how to give them back. */
function crowdTable({ host: { kernel }, part }: Scene, free: number): () => void {
  const empty = Array.from({ length: MAX_MEMORY_MAPS }, (_, at) => mapAt(at + 1) + MemoryMap.Part)
    .filter((word) => kernel.words[word] === 0)
    .slice(free)
  for (const word of empty) kernel.words[word] = part
  return () => {
    for (const word of empty) kernel.words[word] = 0
  }
}

inRust("a borrower changes the parent's mapping, and only that", async () => {
  scene = await begin()
  const { host, files, image, parent, part } = scene
  store(image, AT.copy + X, FIRST)
  store(image, OWN, FIRST)
  const rows = files.rows(parent.slot)
  const child = await lends(scene, image)
  expect(child).not.toBe(parent)
  expect(files.home(part)[X]).toBe(FIRST)
  expect(files.rows(parent.slot)).toEqual([])
  expect(files.rows(child.slot)).toEqual(rows)
  store(image, AT.copy + X, SECOND)
  store(image, OWN, SECOND)

  expect(await host.ends(image)).toBe(parent)
  expect(seen(image, X)).toEqual({ copy: SECOND, twin: SECOND, own: FIRST })
  expect(files.home(part)[X]).toBe(SECOND)
  expect(files.rows(parent.slot)).toEqual(rows)
  await host.comes(image)
  expect(files.writers(part)).toBe(1)
  // Nobody had to copy the whole file for that, and each has left before the next one came.
  const [one, other] = [parent.pid, child.pid]
  expect(files.log.filter((line) => line !== "sweep")).toEqual([
    `before ${one}`,
    `out ${one}`,
    `in ${other}`,
    `before ${other}`,
    `out ${other}`,
    `in ${one}`,
  ])
})

inRust(
  "what the parent has stored since its last exchange is in the file before its child is there",
  async () => {
    scene = await begin()
    const { host, files, image, part } = scene
    store(image, AT.copy + X, FIRST)
    let had: number | undefined
    const { fork } = host.kernel
    host.kernel.fork = (slot) => {
      had = files.home(part)[X]
      return fork.call(host.kernel, slot)
    }
    await lends(scene, image)
    expect(had).toBe(FIRST)
  },
)

inRust("a parent gets the file's bytes when its child was cut off in an exchange", async () => {
  scene = await begin()
  const { host, files, image, parent, part, number } = scene
  store(image, AT.copy + X, FIRST)
  store(image, OWN, FIRST)
  const child = await lends(scene, image)
  store(image, AT.copy + X, SECOND)
  store(image, AT.twin + X, THIRD)
  store(image, OWN, SECOND)
  const { calls, core } = files
  expect(calls.call("mapping_turn", core.caller(child.slot), Turn.Torn, 0)).toBe(0)

  expect(await host.ends(image)).toBe(parent)
  // It can bring nothing any more, so nobody may believe that it has ended well.
  expect(child.over).toBe(KILLED)
  expect(scene.said).toHaveLength(1)
  expect(files.rows(parent.slot).map((row) => files.isFilled(row))).toEqual([false])
  await host.comes(image)
  expect(files.rows(parent.slot).map((row) => files.isFilled(row))).toEqual([true])
  expect(seen(image, X)).toEqual({ copy: FIRST, twin: FIRST, own: FIRST })
  expect(files.home(part)[X]).toBe(FIRST)
  const last = files.log.slice(-2)
  expect(last).toEqual([`fill ${part}`, `in ${parent.pid}`])
  expect(files.inside(number)).toBe(1)
})

inRust("one that fails as soon as it is in counts no more for its parent", async () => {
  scene = await begin()
  const { host, files, image, parent, number } = scene
  await host.goes(image)
  host.forks(image)
  const child = childOf(image)
  files.onIn = () => {
    throw new Error("its buffer never comes")
  }
  await host.comes(image)
  expect(child.over).toBe(KILLED)
  expect(files.inside(number)).toBe(0)
  files.onIn = () => {}
  expect(await host.ends(image, KILLED)).toBe(parent)
  await host.comes(image)
  expect(files.inside(number)).toBe(1)
})

inRust("a thread that fails at its end is counted out once, and its sibling is not", async () => {
  scene = await begin()
  const { host, files, image, number } = scene
  const thread = startThread(scene)
  const beside = host.on(host.shared.get(number), thread)
  await host.comes(beside)
  expect(files.inside(number)).toBe(2)
  files.onIn = () => {
    throw new Error("its buffer never comes")
  }
  await host.goes(beside)
  files.onIn = () => {}
  expect(thread.over).toBe(KILLED)
  expect(files.inside(number)).toBe(1)
  // It has left once, whoever asks again.
  await host.ends(beside, KILLED)
  expect(files.inside(number)).toBe(1)
  expect(await host.ends(image, KILLED)).toBeUndefined()
  expect(files.inside(number)).toBe(0)
})

inRust(
  "turns stand still while a thread sleeps inside, and go on once it was ended there",
  async () => {
    scene = await begin()
    const { host, files, image, parent, number } = scene
    const thread = startThread(scene)
    const beside = host.on(host.shared.get(number), thread)
    await host.comes(beside)
    const { calls, core } = files
    const since = (): number => {
      expect(calls.call("mapping_turn", core.caller(parent.slot), Turn.Renew, 0)).toBe(0)
      return Number(calls.first())
    }
    const again = async (): Promise<number> => {
      await host.goes(image)
      await host.comes(image)
      return since()
    }
    await again()
    const stands = await again()
    expect(await again()).toBe(stands)
    thread.over = KILLED
    await host.goes(beside)
    expect(await again()).toBeGreaterThan(stands)
    await host.ends(beside, KILLED)
    await host.ends(image, KILLED)
  },
)

inRust("in a torn memory nobody is counted out any more, and each thread ends", async () => {
  scene = await begin()
  const { host, files, image, parent, number } = scene
  const thread = startThread(scene)
  const beside = host.on(host.shared.get(number), thread)
  await host.comes(beside)
  const { calls, core } = files
  expect(calls.call("mapping_turn", core.caller(thread.slot), Turn.Torn, 0)).toBe(0)
  await host.goes(beside)
  await host.goes(image)
  expect([thread.over, parent.over]).toEqual([KILLED, KILLED])
  expect(files.inside(number)).toBe(2)
  expect(files.log.filter((line) => line.startsWith("out"))).toEqual([])
  await host.ends(beside, KILLED)
  await host.ends(image, KILLED)
})

inRust("exec lets go of the turn once, and ends the program when its memory was torn", async () => {
  scene = await begin()
  const { host, files, image, parent, number } = scene
  host.replaces(image)
  expect(files.inside(number)).toBe(0)
  await host.goes(image)
  expect(files.log).toEqual([`out ${parent.pid}`])
  await host.comes(image)
  const { calls, core } = files
  expect(calls.call("mapping_turn", core.caller(parent.slot), Turn.Torn, 0)).toBe(0)
  let thrown: unknown
  try {
    host.replaces(image)
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBe(LEAVE)
  expect(parent.over).toBe(KILLED)
  await host.ends(image, KILLED)
})

inRust(
  "a Worker that was told to stop counts nobody out, and its programs are over once it has stopped",
  async () => {
    const { host, files, page, image, parent, number } = await begin()
    const { kernel } = page
    const { worker } = host.kernel
    kernel.condemn(worker)
    await expect(host.goes(image)).rejects.toThrow()
    // It could still write. So nobody may hear of the end, and its turn stays as it is.
    expect(parent.over).toBeUndefined()
    expect(kernel.memoryOf(parent.slot)).toBe(number)
    expect(files.inside(number)).toBe(1)
    await kernel.recover(worker)
    expect(kernel.memoryOf(parent.slot)).toBe(NONE)
  },
)

inRust("a child that is sent away has rows of its own before it goes", async () => {
  scene = await begin()
  const { host, files, image, parent, part } = scene
  host.crowded = true
  store(image, OWN, FIRST)
  const rows = files.rows(parent.slot)
  let child = NONE
  host.sends = ({ proc }) => {
    child = proc.slot
    expect(host.kernel.memoryOf(child)).toBeLessThan(NONE)
    expect(files.rows(child)).toHaveLength(1)
    expect(files.rows(child).map((row) => files.flags(row) & MapFlag.Filled)).toEqual([0])
    expect(files.writers(part)).toBe(2)
    return true
  }
  await host.goes(image)
  host.forks(image)
  expect(childOf(image)).toBe(parent)
  expect(files.rows(parent.slot)).toEqual(rows)
  await host.comes(image)
  store(image, AT.copy + X, FIRST)

  // It is over before anybody has begun it.
  endProcess(host.kernel, child, exited(0))
  expect(files.writers(part)).toBe(1)
  expect(files.rows(parent.slot)).toEqual(rows)
  expect(seen(image, X)).toMatchObject({ copy: FIRST, own: FIRST })
})

inRust("a child that could not be sent away borrows, and leaves no second list", async () => {
  scene = await begin()
  const { host, files, image, parent, part } = scene
  host.crowded = true
  const rows = files.rows(parent.slot)
  let tries = 0
  host.sends = () => {
    tries++
    expect(files.writers(part)).toBe(2)
    return false
  }
  const child = await lends(scene, image)
  expect(tries).toBe(1)
  expect(files.rows(child.slot)).toEqual(rows)
  expect(files.writers(part)).toBe(1)
  store(image, AT.copy + X, SECOND)
  expect(await host.ends(image)).toBe(parent)
  expect(seen(image, X)).toMatchObject({ copy: SECOND, twin: SECOND })
})

inRust("without room for a second list no child is sent away, and it borrows", async () => {
  scene = await begin()
  const { host, files, image, parent, part } = scene
  host.crowded = true
  host.sends = () => {
    throw new Error("it has no rows")
  }
  const giveBack = crowdTable(scene, 0)
  const child = await lends(scene, image)
  giveBack()
  expect(childOf(image)).toBe(child)
  expect(host.kernel.proc(child.slot, P.Kill)).toBe(0)
  expect(host.kernel.proc(parent.slot, P.Kill)).toBe(0)
  expect(files.writers(part)).toBe(1)
})

inRust("a waiting parent moves, and has the file before it runs", async () => {
  scene = await begin()
  const { host, files, image, parent, part } = scene
  store(image, OWN, FIRST)
  const child = await lends(scene, image)
  store(image, OWN, SECOND)
  store(image, AT.copy + X, SECOND)

  const [lender, ...others] = host.frees(image)
  expect([lender?.proc, others, image.lenders]).toEqual([parent, [], []])
  expect(files.writers(part)).toBe(2)
  expect(files.rows(parent.slot).map((row) => files.isFilled(row))).toEqual([false])
  await host.ends(image)
  expect(child.over).toBe(exited(0))
  // Only the parent keeps the file now, and has no memory yet.
  expect(files.writers(part)).toBe(1)
  expect(files.parts()).toEqual([part])

  const home = host.moved(parent)
  host.resumes(home, lender!)
  await host.comes(home)
  expect(seen(home, X)).toEqual({ copy: SECOND, twin: SECOND, own: FIRST })
  expect(files.log.slice(-2)).toEqual([`fill ${part}`, `in ${parent.pid}`])
  store(home, AT.copy + X, THIRD)
  await host.goes(home)
  expect(files.home(part)[X]).toBe(THIRD)
})

inRust(
  "of nested loans the nearest parent moves, and the one behind it gets that memory",
  async () => {
    scene = await begin()
    const { host, files, image, parent, part } = scene
    store(image, OWN, FIRST)
    const child = await lends(scene, image)
    store(image, OWN, SECOND)
    const last = await lends(scene, image)
    expect(image.lenders.map(({ proc }) => proc)).toEqual([parent, child])
    store(image, AT.copy + X, THIRD)

    const lenders = host.frees(image)
    expect(lenders.map(({ proc }) => proc)).toEqual([parent, child])
    expect(files.rows(child.slot)).toHaveLength(1)
    expect(files.rows(parent.slot)).toEqual([])
    await host.ends(image)
    expect(last.over).toBe(exited(0))

    const home = host.moved(child)
    const own = lenders.pop()!
    home.lenders = lenders
    host.resumes(home, own)
    await host.comes(home)
    expect(seen(home, X)).toEqual({ copy: THIRD, twin: THIRD, own: SECOND })
    store(home, AT.copy + X, FIRST)
    expect(await host.ends(home)).toBe(parent)
    await host.comes(home)
    expect(seen(home, X)).toEqual({ copy: FIRST, twin: FIRST, own: FIRST })
    expect(files.writers(part)).toBe(1)
  },
)

inRust("when the table is full only the parents that wait are over", async () => {
  scene = await begin()
  const { host, files, image, parent, part } = scene
  const child = await lends(scene, image)
  const last = await lends(scene, image)
  const rows = files.rows(last.slot)
  const giveBack = crowdTable(scene, 0)
  expect(host.frees(image)).toEqual([])
  giveBack()
  expect([parent.over, child.over, last.over]).toEqual([KILLED, KILLED, undefined])
  expect(image.lenders).toEqual([])
  expect(files.rows(last.slot)).toEqual(rows)
  expect(files.writers(part)).toBe(1)
  // It goes on as if nothing had happened.
  store(image, AT.copy + X, THIRD)
  await host.goes(image)
  expect(files.home(part)[X]).toBe(THIRD)
})

inRust("a parent that was killed moves nowhere, and the one behind it does", async () => {
  scene = await begin()
  const { host, files, image, parent, part } = scene
  store(image, OWN, FIRST)
  const child = await lends(scene, image)
  await lends(scene, image)
  setProcessWord(host.kernel, child.slot, P.Kill, Signal.KILL)
  const [lender, ...others] = host.frees(image)
  expect([lender?.proc, others]).toEqual([parent, []])
  expect(child.over).toBe(KILLED)
  expect(files.writers(part)).toBe(2)
  const home = host.moved(parent)
  host.resumes(home, lender!)
  await host.comes(home)
  expect(seen(home, X).own).toBe(FIRST)
})

inRust(
  "parents stay while a mapping of their child is half done, and move afterwards",
  async () => {
    scene = await begin()
    const { host, files, image, parent, part } = scene
    await lends(scene, image)
    const [row] = files.rows(childOf(image).slot)
    const settled = files.flags(row!)
    for (const flags of [settled | MapFlag.Changing, settled & ~MapFlag.Filled]) {
      files.setFlags(row!, flags)
      expect(host.frees(image)).toEqual([])
      expect(image.lenders.map(({ proc }) => proc)).toEqual([parent])
      expect(files.writers(part)).toBe(1)
      expect(host.kernel.proc(parent.slot, P.Kill)).toBe(0)
    }
    files.setFlags(row!, settled)
    const [lender] = host.frees(image)
    expect(lender?.proc).toBe(parent)
    expect(files.writers(part)).toBe(2)
    host.resumes(host.moved(parent), lender!)
  },
)

inRust("a parent keeps waiting for a memory that was torn, and is not killed for it", async () => {
  scene = await begin()
  const { host, files, image, parent } = scene
  const child = await lends(scene, image)
  const { calls, core } = files
  expect(calls.call("mapping_turn", core.caller(child.slot), Turn.Torn, 0)).toBe(0)
  expect(host.frees(image)).toEqual([])
  expect(host.kernel.proc(parent.slot, P.Kill)).toBe(0)
  expect(await host.ends(image)).toBe(parent)
  await host.comes(image)
  expect(parent.over).toBeUndefined()
})

inRust(
  "a fork that gets a memory at once hears when there is no room for its mappings",
  async () => {
    scene = await begin()
    const { host, files, image, parent, part } = scene
    await host.goes(image)
    const giveBack = crowdTable(scene, 0)
    expect(host.copies(image)).toBeUndefined()
    giveBack()
    expect(parent.forkResult).toBe(-Errno.AGAIN)
    // Nobody else can have what it had asked for before that.
    expect(host.kernel.keptFor(parent.slot)).toBe(NONE)
    expect(parent.over).toBeUndefined()
    expect(host.living()).toEqual([parent])
    expect(files.writers(part)).toBe(1)
    await host.comes(image)
  },
)

inRust(
  "a fork that gets a memory at once fills it from the file, and not from its parent",
  async () => {
    scene = await begin()
    const { host, files, image, parent, part } = scene
    store(image, OWN, FIRST)
    await host.goes(image)
    const copy = host.copies(image)!
    const child = childOf(copy)
    expect(parent.forkResult).toBe(child.pid)
    expect(files.writers(part)).toBe(2)
    // Somebody else changes the file before the child is there.
    files.home(part)[X] = SECOND
    await host.comes(copy)
    expect(seen(copy, X)).toEqual({ copy: SECOND, twin: SECOND, own: FIRST })
    await host.comes(image)
  },
)

inRust("the parent of a vfork moves before its child changes a mapping", async () => {
  scene = await begin()
  const { host, files, image, parent, part } = scene
  store(image, OWN, FIRST)
  store(image, ON_STACK, FIRST)
  parent.borrowed = true
  const child = await lends(scene, image)
  expect(image.lenders[0]?.shared).toBe(true)
  store(image, OWN, SECOND)
  store(image, ON_STACK, SECOND)
  store(image, AT.copy + X, SECOND)
  expect(host.beforeMapping(child)).toBe(0)
  // The child has noticed nothing.
  expect(bytesOf(image)[ON_STACK]).toBe(SECOND)
  const [lender] = host.parted
  expect(lender?.proc).toBe(parent)
  expect(files.writers(part)).toBe(2)
  const second = await files.map(image, child, NEXT)
  expect(files.rows(child.slot)).toHaveLength(2)
  expect(files.rows(parent.slot)).toHaveLength(1)

  const home = host.moved(parent)
  host.resumes(home, lender!)
  await host.goes(image)
  await host.comes(home)
  // It sees what they shared, with its own stack.
  expect(seen(home, X)).toEqual({ copy: SECOND, twin: SECOND, own: SECOND })
  expect(bytesOf(home)[ON_STACK]).toBe(FIRST)
  await host.ends(image)
  expect(files.parts()).toEqual([part])
  expect(files.parts()).not.toContain(second)
})

inRust("without room for the parent of a vfork its child changes no mapping", async () => {
  scene = await begin()
  const { host, files, image, parent, part } = scene
  parent.borrowed = true
  const child = await lends(scene, image)
  host.kernel.limitMemories(1)
  expect(host.beforeMapping(child)).toBe(ENOMEM)
  host.kernel.limitMemories(0)
  expect(image.lenders.map(({ proc, shared }) => [proc, shared])).toEqual([[parent, true]])
  expect(files.writers(part)).toBe(1)
  expect(await host.ends(image)).toBe(parent)
})

inRust("nobody moves for a program that is alone", async () => {
  scene = await begin()
  const { host, files, parent, part } = scene
  expect(host.beforeMapping(parent)).toBe(0)
  expect(files.writers(part)).toBe(1)
})

inRust("a thread comes in while another one unmaps what it has just found", async () => {
  scene = await begin()
  const { host, files, image, parent, part, number } = scene
  const other = await files.map(image, parent, NEXT)
  const [found, kept] = files.rows(parent.slot)
  const thread = startThread(scene)
  const beside = host.on(host.shared.get(number), thread)
  // The first call finds a mapping, and the second one asks for what comes after it.
  let calls = 0
  const { core } = files
  const { whole } = core
  core.whole = <T>(work: () => T): T => {
    if (++calls === 2) {
      core.whole = whole
      files.unmap(parent, found!)
    }
    return whole.call(core, work) as T
  }
  await host.comes(beside)
  expect(files.rows(parent.slot)).toEqual([kept!])
  expect([thread.over, parent.over, scene.said]).toEqual([undefined, undefined, []])
  expect(files.inside(number)).toBe(2)
  const isOld = files.first(part) === kept
  const [left, { copy }] = isOld ? ([part, AT] as const) : ([other, NEXT] as const)
  store(beside, copy + X, SECOND)
  await host.ends(beside, THREAD_OVER)
  expect(files.home(left)[X]).toBe(SECOND)
  expect(files.rows(parent.slot)).toEqual([kept!])
})

inRust(
  "others make calls while a program that broke down in the middle of one still waits",
  async () => {
    scene = await begin()
    const { host, files, image, parent, part } = scene
    const { kernel, calls } = host
    const other = host.task()
    store(image, AT.copy + X, FIRST)
    let wasHeld = false
    let had: number | undefined
    const during: unknown[] = []
    files.onBefore = async () => {
      await pause()
      during.push(kernel.mutex.holder, host.files.waiter, calls.halfOpen, parent.over)
      during.push(files.opens(other) >= 0, kernel.mutex.holder)
    }
    const { end } = kernel
    kernel.end = (slot, over) => {
      if (slot === parent.slot) had = files.home(part)[X]
      end.call(kernel, slot, over)
    }
    host.runs(image, async () => {
      host.files.waiter = calls.halfOpen = SOMEBODY
      try {
        breaksDown(scene!)
      } finally {
        wasHeld = kernel.mutex.held()
      }
    })
    while (parent.image) await pause()
    expect(wasHeld).toBe(true)
    expect(during).toEqual([0, Waiter.NOBODY, 0, undefined, true, 0])
    expect(had).toBe(FIRST)
    expect(parent.over).toBe(exited(1))
    endProcess(kernel, other.slot, exited(0))
  },
)

inRust("a second thread keeps the mappings until it is over too", async () => {
  scene = await begin()
  const { host, files, image, parent, part, number } = scene
  const thread = startThread(scene)
  const beside = host.on(host.shared.get(number), thread)
  await host.comes(beside)
  store(beside, AT.copy + X, SECOND)
  expect(await host.ends(beside, THREAD_OVER)).toBeUndefined()
  expect(files.home(part)[X]).toBe(SECOND)
  expect(files.writers(part)).toBe(1)
  expect(files.rows(parent.slot)).toHaveLength(1)
  store(image, AT.copy + X, THIRD)
  let had: number | undefined
  const { end } = host.kernel
  host.kernel.end = (slot, over) => {
    had = files.home(part)[X]
    end.call(host.kernel, slot, over)
  }
  await host.ends(image)
  // Whoever hears of the end finds everything in the file.
  expect(had).toBe(THIRD)
  expect(files.parts()).toEqual([])
})

inRust("exec beside another thread keeps the mappings until that has left as well", async () => {
  scene = await begin()
  const { host, files, image, parent, part, number } = scene
  const { kernel } = host
  const beside = host.on(host.shared.get(number), startThread(scene))
  await host.comes(beside)
  const job = {
    kind: Job.Exec,
    module: host.program.id,
    value: 0,
    arena: 0,
    from: 0,
    block: 0,
    bytes: 0,
  }
  kernel.replace(
    parent.slot,
    job,
    { path: "/next", args: new Uint8Array(0), name: "next" },
    kernel.worker,
  )
  store(image, AT.copy + X, FIRST)
  // The first thread hands over to nobody yet: its process still has the memory.
  await host.ends(image, THREAD_OVER)
  expect(files.home(part)[X]).toBe(FIRST)
  expect(files.writers(part)).toBe(1)
  expect(files.parts()).toEqual([part])
  store(beside, AT.copy + X, SECOND)
  let had: number | undefined
  const { end } = kernel
  kernel.end = (slot, over) => {
    had = files.home(part)[X]
    end.call(kernel, slot, over)
  }
  await host.ends(beside, THREAD_OVER)
  expect(had).toBe(SECOND)
  expect(kernel.memoryOf(parent.home)).toBe(NONE)
  expect(files.parts()).toEqual([])
  expect(kernel.proc(parent.home, P.Job)).toBe(Job.Exec)
  kernel.finishJob(parent.home)
  endProcess(kernel, parent.home, exited(0))
})

inRust("of processes that share a memory the last one lets go of the mappings", async () => {
  scene = await begin()
  const { host, files, image, parent, part, number } = scene
  const { kernel, caller } = groupCalls(host.core!, parent)
  expect(kernel.open_group(caller)).toBe(0)
  const slot = kernel.spawn_child(caller, Date.now(), SpawnHow.SHARES_MEMORY, 0, 0, 0)
  expect(slot).toBeGreaterThan(parent.slot)
  const beside = host.on(host.shared.get(number), host.adopts(slot))
  await host.comes(beside)
  store(image, AT.copy + X, FIRST)
  await host.ends(image)
  expect(files.home(part)[X]).toBe(FIRST)
  expect(files.writers(part)).toBe(1)
  expect(files.rows(slot)).toHaveLength(1)
  store(beside, AT.copy + X, SECOND)
  await host.goes(beside)
  expect(files.home(part)[X]).toBe(SECOND)
  await host.comes(beside)
  await host.ends(beside)
  expect(files.parts()).toEqual([])
})

inRust("a program that waits for a part waits without having it", async () => {
  scene = await begin()
  const { host, files, page, image, parent, part } = scene
  await lends(scene, image)
  const [lender] = host.frees(image)
  const home = host.moved(parent)
  host.resumes(home, lender!)
  const agent = page.kernel.core as RustCore
  const calls = new MappingCalls(agent)
  const busy = (action: Busy): number => calls.call("mapping_busy", agent.caller(0), part, action)
  expect(busy(Busy.Take)).toBe(0)
  let waits = 0
  files.onBusy = (which, holder) => {
    expect([which, holder]).toEqual([part, agent.worker + 1])
    if (++waits === 3) expect(busy(Busy.Release)).toBe(0)
  }
  files.log.length = 0
  await host.comes(home)
  expect(files.log).toEqual(["busy", "busy", "busy", `fill ${part}`, `in ${parent.pid}`])
})

inRust(
  "a buffer that comes late is asked for, and one that never comes ends the program",
  async () => {
    scene = await begin()
    const { host, files, image, parent, part } = scene
    await lends(scene, image)
    const [lender] = host.frees(image)
    const home = host.moved(parent)
    host.resumes(home, lender!)
    const rows = new Rows(files.core)
    const filled: number[] = []
    const thread = { fill: (which: number) => void filled.push(which) }
    const { slot } = parent
    const busyOver = (): Promise<void> => Promise.reject(new Error("nobody has it"))
    const answers = [Errno.AGAIN, 0, Errno.NOMEM]
    let isHere = false
    const buffers = {
      get: (which: number) => (isHere ? files.buffers.get(which) : undefined),
      request: async () => {
        const errno = answers.shift()!
        isHere = errno === 0
        return errno
      },
    }
    await refill({ rows, slot, buffers, thread, busyOver })
    expect(filled).toEqual([part])
    const [row] = files.rows(slot)
    files.setFlags(row!, files.flags(row!) & ~MapFlag.Filled)
    isHere = false
    await expect(refill({ rows, slot, buffers, thread, busyOver })).rejects.toThrow(
      `(${Errno.NOMEM})`,
    )
    // One that throws has torn the memory and has the part no more.
    isHere = true
    const breaks = {
      fill: () => {
        const { calls, core } = files
        expect(calls.call("mapping_turn", core.caller(slot), Turn.Torn, 0)).toBe(0)
        throw new Error("the copy broke off")
      },
    }
    await expect(refill({ rows, slot, buffers, thread: breaks, busyOver })).rejects.toThrow(
      "the copy broke off",
    )
    await host.comes(home)
    expect(parent.over).toBe(KILLED)
    expect(home.spoiled).toBe(true)
  },
)

inRust("programs that map nothing are not asked", async () => {
  scene = await begin()
  const { host, files, image, parent } = scene
  files.selected = () => false
  await host.goes(image)
  files.log.length = 0
  const child = await lends(scene, image)
  // Not even the kernel, when one leaves.
  let asked = 0
  const { core } = files
  const { whole } = core
  core.whole = <T>(work: () => T): T => {
    asked++
    return whole.call(core, work) as T
  }
  expect(host.mappings!.part(image, child, parent)).toBe(true)
  core.whole = whole
  expect(asked).toBe(0)
  await host.ends(image)
  expect(child.over).toBe(exited(0))
  expect(files.log.filter((line) => line !== "sweep")).toEqual([])
})

/** The program is cut off while it makes a file, and has the kernel's lock. The usual build has no steps, so there it only has that. */
function breaksDown({ host: { kernel }, files, parent }: Scene): void {
  if (coreNamed(process.env.LAB_CORE) !== Core.CHECKED) {
    kernel.mutex.take()
    throw new TypeError("a fault")
  }
  const { words, worker, mutex } = kernel
  const cut = afterSteps(3, Mishap.ERROR, words, worker, () => whenStepped(undefined))
  whenStepped(() => {
    if (mutex.held()) cut()
  })
  files.opens(parent)
}
interface GroupCalls {
  open_group(caller: number): number
  spawn_child(caller: number, now: number, how: number, ...more: number[]): number
}
function groupCalls(core: RustCore, { slot }: Task) {
  return { kernel: core.kernel as unknown as GroupCalls, caller: core.caller(slot) }
}
/** A second thread in this Worker, as the kernel gives it to one. */
function startThread({ host, parent }: Scene): Task {
  const { kernel, program } = host
  // One that has not begun gets none.
  kernel.begin()
  kernel.addModule(program.id, Job.Thread)
  expect(kernel.spawnThread(parent.slot, program.id, 0)).toBeGreaterThan(1)
  const slot = kernel.nextJob(true)
  expect(slot).toBe(kernel.proc(parent.slot, P.NextThread) - 1)
  kernel.finishJob(slot)
  return host.adopts(slot)
}
