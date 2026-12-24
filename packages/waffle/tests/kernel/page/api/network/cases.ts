/** Programs that talk to the page in a real browser. */
import type { RuntimeLocalListener } from "../../../../../kernel/page/types/network.ts"
import { ENV, type PageCase, type Place, textOf } from "../case.ts"
import { type Client, Service } from "./service.ts"

const DIALS = "/usr/bin/dials"
const FOLDER = "/tmp"
const PATH = `${FOLDER}/service`
const EXITED = { kind: "exited", code: 0, status: 0 }
const CONNECTIONS = 100
/** Several times what a connection holds. */
const BYTES = 300_000
/** One program with a slow page. */
const MUCH = 20_000_000
const encoder = new TextEncoder()

async function listen({ runtime }: Place): Promise<RuntimeLocalListener> {
  const network = await runtime.network()
  const { handle, release } = await runtime.filesystem.directoryHandle(FOLDER)
  const credentials = { pid: 0, uid: 1000, gid: 1000 }
  try {
    return await network.listenLocal({ directory: handle, name: "service", credentials })
  } finally {
    release()
  }
}
/** The runtime answers at the port for as long as somebody has the other end, so whoever had it closes that too. */
async function end(listener: RuntimeLocalListener, port = listener.port): Promise<void> {
  await listener.close()
  port.close()
}
/** What the program prints while `serve` answers it. */
async function served(
  place: Place,
  serve: (client: Client) => Promise<unknown>,
  args: readonly string[],
): Promise<unknown> {
  const listener = await listen(place)
  // As a product does that has its service in a Worker.
  const port = structuredClone(listener.port, { transfer: [listener.port] })
  const work: Promise<unknown>[] = []
  new Service(port, (client) => void work.push(serve(client)))
  try {
    const { stdout, exit } = await place.runtime.run(DIALS, args, { env: ENV })
    await Promise.all(work)
    return [textOf(stdout.bytes), exit]
  } finally {
    await end(listener, port)
  }
}
async function echo(client: Client): Promise<void> {
  for await (const bytes of client.all()) await client.sendAll(bytes)
  await client.close()
}
/** The page is the one who can reach the network: a program asks for an address, and gets what is there. */
async function download(client: Client): Promise<void> {
  const { body } = await fetch(await client.text())
  const reader = body!.getReader()
  for (let next = await reader.read(); !next.done; next = await reader.read())
    await client.sendAll(next.value)
  await client.close()
}

export const networkCases: readonly PageCase[] = [
  {
    name: "a hundred connections at once carry more than they hold, and nothing of them is left",
    right: [[`${CONNECTIONS} of ${CONNECTIONS}\n`, EXITED], {}],
    async got(place) {
      let answer: unknown
      // The first call starts what stays until the end.
      await end(await listen(place))
      const left = await place.left(async () => {
        const args = ["many", PATH, `${CONNECTIONS}`, `${BYTES}`]
        answer = await served(place, echo, args)
      })
      return [answer, left]
    },
  },
  {
    name: "one connection carries many bytes both ways",
    right: ["1 of 1\n", EXITED],
    got: (place) => served(place, echo, ["many", PATH, "1", `${MUCH}`]),
  },
  {
    name: "a program gets what the page has fetched for it",
    right: ["the answer", EXITED],
    async got(place) {
      const url = URL.createObjectURL(new Blob([encoder.encode("the answer")]))
      try {
        return await served(place, download, ["ask", PATH, url])
      } finally {
        URL.revokeObjectURL(url)
      }
    },
  },
  {
    name: "a program that waits for an answer sees the end when the listener closes, and the next one finds nobody",
    right: [
      ["", EXITED],
      ["connect: No such file or directory\n", { kind: "exited", code: 1, status: 1 }],
    ],
    async got(place) {
      const listener = await listen(place)
      new Service(listener.port, async (client) => {
        await client.text()
        await listener.close()
      })
      const ask = async (): Promise<unknown> => {
        const { stdout, exit } = await place.runtime.run(DIALS, ["ask", PATH, "x"], { env: ENV })
        return [textOf(stdout.bytes), exit]
      }
      const answers = [await ask(), await ask()]
      await end(listener)
      return answers
    },
  },
]
