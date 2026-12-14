import { afterEach, expect, test } from "bun:test"
import { attachTerminalOutput, createTerminalOutput } from "../browser/terminal-output.js"
import type { RuntimeWorkerRequest } from "../browser/worker/contracts.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"
import { ThreadedProgram } from "./fixtures/threaded-program.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { bytes, iovec, MAIN_COUNT, MAIN_IOV, PATHS, threaded } from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

useGlobalWorkerRestore(afterEach)

test(
  "a threaded exit can wait for delivery of its last stdout record after cancelling guest execution",
  async () => {
    const program = new ThreadedProgram()
    const images = new ThreadImageWorkers()
    const output = createTerminalOutput()
    output.grant(64)
    const { notification } = attachTerminalOutput(output.connection, {
      checkActive() {},
      interrupted: () => false,
      doorbell() {},
    })
    // Supply a real terminal whose reader we can hold. The write fits the initial
    // credit, so only the final flush can be sleeping on the terminal word.
    images.intercept = (message, send) => {
      const request = (Array.isArray(message) ? message[0] : message) as RuntimeWorkerRequest
      if (request?.copyControl && request.sharedMemory) request.terminalOutput = output.connection
      send()
    }
    images.install()
    try {
      const source = await threaded(
        [
          bytes(PATHS, "C"),
          iovec(MAIN_IOV, PATHS, 1),
          `(drop (call $fd_write (i32.const 1) (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT})))`,
          "(return)",
        ].join("\n"),
        "",
      )
      const command = await program.start(source, { filesystem: { storage: "memory" } })
      await eventually(() => Atomics.notify(notification, 0, 1), 1)
      expect(
        output.deliverNext((target, data) => {
          expect(target).toBe(1)
          expect(new TextDecoder().decode(data)).toBe("C")
          return data.length
        }),
      ).toBeTrue()
      expect((await program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
      expect(output.pending()).toBe(0)
    } finally {
      output.close()
      await program.dispose()
    }
  },
  TEST_CAP_MS,
)
