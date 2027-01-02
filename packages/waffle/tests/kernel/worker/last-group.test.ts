import { expect } from "bun:test"
import { Errno } from "../../../kernel/tables/files.ts"
import type { MemoryFile } from "../../store/memory-file.ts"
import { LAST, numberedLog } from "../../store/numbered-log.ts"
import { isLog, Recorder } from "../../store/recorder.ts"
import { bootWith } from "../check.ts"
import { NearDisk } from "../late/near-disk.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { DASH, sh } from "./driver.ts"

/** Keep the same file between boots. Only explicit saves go to it. */
async function boot(file: MemoryFile) {
  let near: NearDisk | undefined
  const host = await bootWith(
    [{ id: "dash", path: DASH, aliases: [] }],
    () => `${RELEASE}/dash.wasm`,
    undefined,
    {
      pages: 512,
      openStore: async (memory, at) => {
        near = new NearDisk(memory, at, false, file)
      },
    },
  ).catch((error: unknown) => {
    near?.end()
    throw error
  })
  if (!near) throw new Error("the shell started without the volume")
  return { host, near }
}

async function filled(gap: boolean): Promise<MemoryFile> {
  const file = new Recorder(numberedLog(LAST - (gap ? 3 : 1)))
  const { host, near } = await boot(file)
  try {
    const made = await sh(host, "echo saved >note && echo old >/tmp/old")
    expect(made).toMatchObject({ err: "", status: 0 })
    expect(near.disk.commit()).toBe(0)
    if (!gap) return file
    for (const text of ["missing", "later"]) {
      expect((await sh(host, `echo ${text} >note`)).status).toBe(0)
      expect(near.disk.commit()).toBe(0)
    }
    const missing = file.steps.length - 3
    return file.after((step, write) => step !== missing || !isLog(write))
  } finally {
    near.end()
  }
}

async function restarted(file: MemoryFile, gap: boolean): Promise<void> {
  const { host, near } = await boot(file)
  try {
    expect(near.disk.volume.hasGap).toBe(gap)
    const read = 'read line <note && echo "$line"'
    expect(await sh(host, `test ! -e /tmp/old && ${read}`)).toMatchObject(says("saved\n"))
    expect(near.disk.commit()).toBe(0)
    // Nobody knows yet that the next save fails.
    expect(await sh(host, `echo changed >note && ${read}`)).toMatchObject(says("changed\n"))
    expect(near.disk.commit()).toBe(-Errno.NOSPC)
    const late = await sh(host, "echo new >other")
    expect(late.err).toContain("No space left on device")
    expect(late.status).not.toBe(0)
    expect(await sh(host, read)).toMatchObject(says("changed\n"))
  } finally {
    near.end()
  }
}
const says = (out: string) => ({ out, err: "", status: 0 })

for (const gap of [false, true])
  testReleased(`dash starts repeatedly after the last group, gap = ${gap}`, async () => {
    const file = await filled(gap)
    for (let i = 0; i < 3; i++) await restarted(file, gap)
  })
