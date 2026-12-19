import { expect, test } from "bun:test"
import type { Descriptor } from "../core/descriptors.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import type { FileSystem } from "../core/filesystem.js"
import { NodeKinds } from "../core/node-kinds.js"
import { SUCCESS } from "../core/wasi/constants.js"
import { setFdFlags } from "../core/wasi/fdstat.js"
import { PipeController, attachPipeEndpoint } from "../proc/pipes.js"

test("pipe open-description flags survive inheritance, duplication and structured cloning", () => {
  const pipe = new PipeController({ relay: "manual" })
  try {
    const reader = pipe.retain(1, "read"),
      writer = pipe.retain(1, "write")
    const inherited = writer.forProcess(2),
      duplicate = pipe.duplicate(writer)
    const transferred = attachPipeEndpoint(structuredClone(inherited.handle()))
    writer.fdflags = 4
    expect(reader.fdflags).toBe(0)
    expect(inherited.fdflags).toBe(4)
    expect(duplicate.fdflags).toBe(4)
    expect(transferred.fdflags).toBe(4)
    transferred.fdflags = 0
    expect(writer.fdflags).toBe(0)
    duplicate.fdflags = 4
    expect(writer.fdflags).toBe(4)
    expect(inherited.fdflags).toBe(4)
    inherited.close()
    duplicate.close()
    writer.close()
    reader.close()
  } finally {
    pipe.dispose()
  }
})

test("flags the kernel stores are not stored again, when the word may be another pipe's", () => {
  const pipe = new PipeController({ relay: "manual" })
  try {
    const end = pipe.retain(1, "read")
    end.kernelEndpoint.pipeFlags!.kernelWrites = true
    const { fdflags } = end.handle()
    const word = new Int32Array(fdflags)
    const entry = {
      resource: {
        kind: NodeKinds.PIPE,
        kernelHandle: 3,
        kernelEndpoint: end.kernelEndpoint,
        get fdflags() {
          return end.fdflags
        },
        set fdflags(flags: number) {
          end.fdflags = flags
        },
      },
    } as unknown as Descriptor
    const fs = {
      // The kernel stored the flags. Before it answers, another thread closes the pipe and opens
      // the next one with the same word.
      setFileFlags(_handle: number, flags: number) {
        word[0] = flags
        word[0] = 0
        return SUCCESS
      },
    } as unknown as FileSystem
    expect(setFdFlags(entry, fs, FDFLAG_NONBLOCK)).toBe(SUCCESS)
    expect(word[0]).toBe(0)
  } finally {
    pipe.dispose()
  }
})
