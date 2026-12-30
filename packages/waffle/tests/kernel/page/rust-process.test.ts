/** The page keeps its process in Rust even when a particular operation cannot be answered. */
import { countsOf } from "../audit/counts.ts"
import { LockKeeper, holderOf } from "../lock-keeper.ts"
import { endProcess, startFor } from "../processes.ts"
import { afterAll, expect, spyOn, test } from "bun:test"
import { EventsInRust } from "../../../kernel/core/events-in-rust.ts"
import { PipesInRust } from "../../../kernel/core/pipes-in-rust.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { KernelError } from "../../../kernel/page/own/kernel-error.ts"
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

withPage("a request with no program is refused before taking the lock", ({ kernel }) => {
  const change = spyOn(kernel, "change")
  try {
    const request = new Uint8Array(Start.WORDS * Int32Array.BYTES_PER_ELEMENT)
    expect(startFor(kernel, 0, request)).toBe(-Errno.INVAL)
    expect(change).not.toHaveBeenCalled()
  } finally {
    change.mockRestore()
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
    const update = spyOn(kernel, "update")
    const lock = new LockKeeper(kernel, PAGE_OWNER)
    lock.take()
    let writing: Promise<number>
    try {
      writing = process.give(write, Uint8Array.of(1))
    } finally {
      lock.drop()
    }
    try {
      expect(await writing).toBe(1)
      expect(update).not.toHaveBeenCalled()
      expect(await process.take(read, 2)).toEqual(Uint8Array.of(1))
    } finally {
      update.mockRestore()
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
