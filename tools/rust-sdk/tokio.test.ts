import { describe, test } from "bun:test"
import { TEST_CAP_MS } from "./caps.ts"
import { checkPorts } from "./port-project.ts"

/** The settings that Linux makes and Waffle's kernel doesn't know. */
const settings = [
  "reuse port",
  "keepalive time",
  "keepalive interval",
  "keepalive retries",
  "time to live",
  "type of service",
  "traffic class",
  "multicast loop",
  "multicast group",
]

function output(datagrams: string, answer: string, workers: boolean) {
  const lines = ["tcp ok", "udp ok", "unix streams ok", `unix datagrams${datagrams}`].concat(
    settings.map((name) => `${name}: ${answer}`),
    ["options ok", "signals ok", "words from a child"],
    workers ? "worker threads ok" : [],
    "network ok",
  )
  return lines.join("\n") + "\n"
}

describe("tokio serves and connects over TCP, UDP and Unix sockets", () => {
  for (const threads of [false, true]) {
    test(
      threads ? "with worker threads" : "in a private command",
      () =>
        checkPorts({
          directory: "tokio",
          ports: ["errno@0.3.14", "mio@1.2.6", "socket2@0.6.7", "tokio@1.55.1"],
          host: output(" ok", "set", true),
          guest: output(": ENOTSUP", "ENOPROTOOPT", threads),
          threads,
        }),
      TEST_CAP_MS,
    )
  }
})
