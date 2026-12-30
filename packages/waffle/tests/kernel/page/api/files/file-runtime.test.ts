/** A disk that the file tests play must stop serving loads when its runtime ends. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { SharedDisk } from "../../../../../store/disk/disk.ts"
import { MemoryFile } from "../../../../store/memory-file.ts"
import { Disk, fileRuntime } from "./file-runtime.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

test.each(Object.values(Disk))("a played disk ends with its runtime (%s)", async (disk) => {
  const turns = spyOn(SharedDisk.prototype, "serveLoads")
  const served = (memory: SharedArrayBuffer): boolean =>
    turns.mock.contexts.some((owner) => owner instanceof SharedDisk && owner.w.buffer === memory)
  try {
    const { runtime, filesystem, memory } = await fileRuntime({ disk, file: new MemoryFile() })
    try {
      await filesystem.writeFile("/tmp/file", "text")
      expect(served(memory)).toBe(true)
    } finally {
      await runtime.dispose()
    }
    turns.mockClear()
    // The next disk must get a turn to answer sync. Other timers in this process can run too.
    const next = await fileRuntime({ disk: Disk.CALM, file: new MemoryFile() })
    try {
      await next.filesystem.sync()
      expect(served(next.memory)).toBe(true)
      expect(served(memory)).toBe(false)
    } finally {
      await next.runtime.dispose()
    }
  } finally {
    turns.mockRestore()
  }
})
