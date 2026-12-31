import { describe, test } from "bun:test"
import { TEST_CAP_MS } from "./caps.ts"
import { checkPorts } from "./port-project.ts"

describe("mio reports every terminal key, pipe, socket and wake through epoll", () => {
  for (const threads of [false, true]) {
    test(
      threads ? "with another thread's wake" : "in a private command",
      () =>
        checkPorts({
          directory: "mio",
          ports: ["mio@1.2.4"],
          host: "mio ok\n",
          guest: "mio ok\n",
          threads,
        }),
      TEST_CAP_MS,
    )
  }
})
