/** The page keeps its process in Rust even when a particular operation cannot be answered. */
import { countsOf } from "../audit/counts.ts"
import { LockKeeper, holderOf } from "../lock-keeper.ts"
import { StartingInRust } from "../../../kernel/core/starting-in-rust.ts"
import { endProcess } from "../processes.ts"
import { afterAll, expect, spyOn, test } from "bun:test"
import { EventsInRust } from "../../../kernel/core/events-in-rust.ts"
import { PipesInRust } from "../../../kernel/core/pipes-in-rust.ts"
import { Answer, InputDemand } from "../../../kernel/core/shared-numbers.ts"
import { openStreams } from "../../../kernel/page/api/streams.ts"
import { KernelError } from "../../../kernel/tables/kernel-error.ts"
import { Notices } from "../../../kernel/page/own/notices.ts"
import { PageProcess, type StartPlan } from "../../../kernel/page/own/process.ts"
import { Errno, G, NONE, P, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { PageInRust } from "../core.ts"
import { Start } from "../../../kernel/tables/apps.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"
import { machineOf } from "./api/life/machine.ts"
import { type OwnPage, openPage } from "./api/streams/page-process.ts"
import { workerOn } from "./beside.ts"

const selected = await chooseForFile(afterAll)
const inRust = test.skipIf(selected === Core.TYPESCRIPT)
const signal = new AbortController().signal
const plan: StartPlan = {
  path: "/bin/command",
  argv: ["command"],
  env: {},
  cwd: "/",
  descriptors: [NONE, NONE, NONE],
}

inRust("a missing module cannot leave the page a TypeScript process", async () => {
  const { kernel, files, image, core } = machineOf()
  const notices = new Notices(kernel.words)
  const missing = new PageInRust(
    kernel,
    core!.ready!.modules,
    () => {},
    () => {
      throw new Error("no room for the module")
    },
  )
  kernel.pageCore = missing
  const before = countsOf(kernel)
  try {
    const opening = PageProcess.open(
      kernel,
      files,
      image,
      notices,
      { signal, ending: signal },
      missing,
    )
    await expect(opening).rejects.toBeInstanceOf(KernelError)
    await expect(opening).rejects.toMatchObject({
      errno: Errno.NOMEM,
      message: `no instance to create page process: errno ${Errno.NOMEM}`,
    })
    expect(countsOf(kernel)).toEqual(before)
  } finally {
    notices.stop()
  }
})

inRust("a refused root setup ends the page's process", async () => {
  const { kernel, files, image, core } = machineOf()
  const notices = new Notices(kernel.words)
  const settled = spyOn(core!.ready!, "settleIn").mockReturnValueOnce(Answer.NOT_HERE)
  const before = countsOf(kernel)
  try {
    const opening = PageProcess.open(
      kernel,
      files,
      image,
      notices,
      { signal, ending: signal },
      core,
    )
    await expect(opening).rejects.toBeInstanceOf(KernelError)
    await expect(opening).rejects.toMatchObject({ errno: Errno.IO })
    expect(countsOf(kernel)).toEqual(before)
  } finally {
    settled.mockRestore()
    notices.stop()
  }
})

inRust("the page's file process has a zero mask before Rust drops the lock", () => {
  const { kernel, core } = machineOf()
  const rust = core!.ready!
  const create = rust.createHost.bind(rust)
  let mask: number | undefined
  const created = spyOn(rust, "createHost").mockImplementationOnce((...given) => {
    const slot = create(...given)
    mask = kernel.proc(slot, P.Umask)
    return slot
  })
  try {
    expect(core!.watches.open()).toBeGreaterThanOrEqual(0)
    expect(mask).toBe(0)
  } finally {
    created.mockRestore()
  }
})

function withPage(name: string, act: (page: OwnPage) => Promise<void> | void): void {
  inRust(name, async () => {
    const page = await openPage()
    try {
      await act(page)
    } finally {
      await page.stop()
    }
  })
}

withPage("a request with no program is refused before taking the lock", ({ core }) => {
  const reserve = spyOn(core!.needed, "reserve")
  try {
    const request = new Uint8Array(Start.WORDS * Int32Array.BYTES_PER_ELEMENT)
    const start = new StartingInRust(core!, 0, request, false)
    expect(start.begin()).toBe(-Errno.INVAL)
    expect(start.isHalfDone).toBe(false)
    expect(reserve).not.toHaveBeenCalled()
  } finally {
    reserve.mockRestore()
  }
})

for (const first of [false, true])
  withPage(
    `a refused start returns the blocks and leaves the pid free, first=${first}`,
    async (page) => {
      const { kernel, process, core } = page
      const before = page.counts()
      const start = spyOn(core!.ready!, "startFor").mockReturnValueOnce(undefined)
      try {
        const starting = first ? process.startFirst(plan, () => {}) : process.start(plan, signal)
        await expect(starting).rejects.toThrow(/start/)
        expect(page.counts()).toEqual(before)
        expect(kernel.words[G.First]).toBe(0)
      } finally {
        start.mockRestore()
      }
    },
  )

for (const operation of ["read", "write", "poll", "close"] as const)
  withPage(`a refused pipe ${operation} leaves the bytes and descriptors alone`, async (page) => {
    const { process, core } = page
    const [read, write] = (await process.pipes(1))[0]!
    const bytes = Uint8Array.of(7)
    await process.give(write, bytes)
    const actions = {
      read: () => process.take(read, 1),
      write: () => process.give(write, bytes),
      poll: () => process.isUnread(write),
      close: () => process.close(read),
    }
    const targets = {
      read: () => spyOn(PipesInRust.prototype, "read").mockReturnValueOnce(undefined),
      write: () => spyOn(PipesInRust.prototype, "write").mockReturnValueOnce(undefined),
      poll: () => spyOn(EventsInRust.prototype, "hasEnded").mockReturnValueOnce(undefined),
      close: () => spyOn(core!.ready!, "close").mockReturnValueOnce(undefined),
    }
    const refused = targets[operation]()
    try {
      await expect(actions[operation]()).rejects.toThrow(operation)
    } finally {
      refused.mockRestore()
    }
    await process.close(write)
    expect(await process.take(read, 2)).toEqual(bytes)
    expect(await process.take(read, 2)).toBeUndefined()
  })

for (const which of ["signalGroup", "endApp"] as const)
  withPage(`a refused ${which} cannot signal through another core`, async ({ core, process }) => {
    const program = (await process.start(plan, signal))!
    const refused = spyOn(core!.ready!, which).mockReturnValueOnce(undefined)
    try {
      const sent = which === "signalGroup" ? program.signal(0) : program.endTree(0)
      await expect(sent).rejects.toThrow(/signal/)
    } finally {
      refused.mockRestore()
    }
  })

withPage("a refused wait reaches the caller of the program", async ({ core, process, kernel }) => {
  const other = workerOn(kernel.memory, kernel.at, 7, []).kernel
  const program = (await process.start(plan, signal))!
  const wait = spyOn(core!.ready!, "wait").mockReturnValue(undefined)
  try {
    endProcess(other, other.find(program.pid), 0)
    await expect(program.over).rejects.toThrow(/wait/)
    await expect(program.left).rejects.toThrow(/wait/)
  } finally {
    wait.mockRestore()
  }
})

for (const which of ["endEverybody", "end"] as const)
  withPage(
    `a refused ${which} cannot end processes through another core`,
    async ({ process, core }) => {
      const rust = core!.ready!
      const refused =
        which === "end"
          ? spyOn(rust, "end").mockReturnValueOnce(undefined)
          : spyOn(rust, "endEverybody").mockReturnValueOnce(undefined)
      try {
        const ending = which === "end" ? process.stop() : process.endPrograms()
        await expect(ending).rejects.toThrow(/end/)
      } finally {
        refused.mockRestore()
      }
    },
  )

withPage("a missing instance cannot make a set of pipes in TypeScript", async (page) => {
  const { kernel, process } = page
  const before = page.counts()
  const saved = kernel.pageCore
  kernel.pageCore = { ready: undefined }
  try {
    await expect(process.pipes(2)).rejects.toThrow(/pipe/)
    expect(page.counts()).toEqual(before)
  } finally {
    kernel.pageCore = saved
  }
})

withPage("a missing instance cannot reserve a program's blocks in TypeScript", async (page) => {
  const { kernel, process } = page
  const saved = kernel.pageCore
  kernel.pageCore = { ready: undefined }
  try {
    const before = page.counts()
    await expect(process.start(plan, signal)).rejects.toThrow(/reserve/)
    expect(page.counts()).toEqual(before)
  } finally {
    kernel.pageCore = saved
  }
})

withPage(
  "a page holding the lock writes only after giving it back",
  async ({ process, kernel }) => {
    const [read, write] = (await process.pipes(1))[0]!
    const send = spyOn(PipesInRust.prototype, "write")
    const lock = new LockKeeper(kernel, PAGE_OWNER)
    lock.take()
    let writing: Promise<number>
    try {
      writing = process.give(write, Uint8Array.of(1))
      expect(send).not.toHaveBeenCalled()
    } finally {
      lock.drop()
    }
    try {
      expect(await writing).toBe(1)
      expect(send).toHaveBeenCalledTimes(1)
      expect(await process.take(read, 2)).toEqual(Uint8Array.of(1))
    } finally {
      send.mockRestore()
    }
  },
)

withPage("an interrupted change is undone before shutdown", async ({ kernel, process }) => {
  const before = kernel.words[G.Marks]!
  kernel.mutex.onMisused = () => {}
  const lock = new LockKeeper(kernel, PAGE_OWNER)
  lock.take()
  lock.cutOff(G.Marks, before + 1)
  expect(kernel.words[G.Marks]).toBe(before + 1)
  await process.endPrograms()
  expect(kernel.words[G.Marks]).toBe(before)
  expect(holderOf(kernel)).toBe(0)
})

withPage("an unanswered count cannot report that a program tree has ended", async (page) => {
  const { core, process, kernel } = page
  const other = workerOn(kernel.memory, kernel.at, 7, []).kernel
  const program = (await process.start(plan, signal))!
  const counted = spyOn(core!.ready!, "appCount").mockReturnValueOnce(Answer.NOT_HERE)
  try {
    endProcess(other, other.find(program.pid), 0)
    expect(await program.over).toBe(0)
    await expect(program.left).rejects.toThrow(/count/)
  } finally {
    counted.mockRestore()
  }
})

withPage(
  "a deferred input waits and opens without a TypeScript update",
  async ({ process, kernel, core }) => {
    expect(kernel).toBeInstanceOf(PageInRust.Owner)
    const demand = spyOn(core!.ready!, "inputDemand")
    const bytes = Uint8Array.of(7)
    const stdin = () =>
      new ReadableStream<Uint8Array>({
        start(source) {
          source.enqueue(bytes)
          source.close()
        },
      })
    try {
      const streams = await openStreams(process, { stdin })
      const over = Promise.withResolvers<void>()
      const carried = streams.carry(over.promise)
      expect(demand.mock.results[0]?.value).toBe(InputDemand.Waiting)
      expect(await process.take(streams.given[0], 1)).toEqual(bytes)
      expect(demand.mock.results.at(-1)?.value).toBe(InputDemand.Wanted)
      expect(await process.take(streams.given[0], 1)).toBeUndefined()
      await streams.handedOver()
      over.resolve()
      await carried
      await streams.close()
    } finally {
      demand.mockRestore()
    }
  },
)

withPage(
  "only stdin waits for demand and the last reader can leave first",
  async ({ process, core }) => {
    const pairs = await process.pipes(2, true)
    const [read, write] = pairs[0]!
    const output = pairs[1]![1]
    const demand = spyOn(core!.ready!, "inputDemand")
    try {
      const open = () => false
      const waiting = process.whenReading(write, open)
      expect(demand.mock.results[0]?.value).toBe(InputDemand.Waiting)
      expect(await process.whenReading(output, open)).toBe(true)
      await process.close(read)
      process.goOn()
      expect(await waiting).toBe(false)
      expect(demand.mock.results.at(-1)?.value).toBe(InputDemand.Gone)
    } finally {
      demand.mockRestore()
    }
  },
)

withPage(
  "a cancelled input never asks about the next pipe with its number",
  async ({ process, core }) => {
    const [read, write] = (await process.pipes(1, true))[0]!
    let closed = false
    const waiting = process.whenReading(write, () => closed)
    closed = true
    await process.close(read)
    await process.close(write)
    const [, next] = (await process.pipes(1))[0]!
    expect(next).toBe(write)
    const demand = spyOn(core!.ready!, "inputDemand")
    try {
      process.goOn()
      expect(await waiting).toBe(false)
      expect(demand).not.toHaveBeenCalled()
      expect(await process.whenReading(next, () => false)).toBe(true)
      expect(demand).toHaveBeenCalled()
    } finally {
      demand.mockRestore()
    }
  },
)

withPage("the last reader can close after requesting input", async ({ process }) => {
  const [read, write] = (await process.pipes(1, true))[0]!
  expect(await process.take(read, 1, () => true)).toBeUndefined()
  expect(await process.whenReading(write, () => false)).toBe(true)
  await process.close(read)
  expect(await process.whenReading(write, () => false)).toBe(false)
})

withPage("a refused demand check cannot open a source in TypeScript", async ({ process, core }) => {
  const [, write] = (await process.pipes(1, true))[0]!
  const refused = spyOn(core!.ready!, "inputDemand").mockReturnValueOnce(Answer.NOT_HERE)
  try {
    const demand = process.whenReading(write, () => false)
    await expect(demand).rejects.toBeInstanceOf(KernelError)
    await expect(demand).rejects.toMatchObject({ errno: Errno.IO })
    expect(refused).toHaveBeenCalled()
  } finally {
    refused.mockRestore()
  }
})
