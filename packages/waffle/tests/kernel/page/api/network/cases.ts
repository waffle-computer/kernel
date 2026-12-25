/** Programs that talk to the page in a real browser. */
import type {
  RuntimeLocalListener,
  RuntimeNetwork,
} from "../../../../../kernel/page/types/network.ts"
import { DASH, ENV, type PageCase, type Place, textOf } from "../case.ts"
import type { NetConnect } from "../../../../../browser/net/outbound.ts"
import { Names } from "./names.ts"
import { type Client, Service } from "./service.ts"

const DIALS = "/usr/bin/dials"
const ADDRESSES = "/usr/bin/addresses"
const CREW = "/usr/bin/crew"
const IMAGES = "/usr/bin/images"
const HOSTS = "/etc/hosts"
const LOCALHOST = ["::1", "127.0.0.1"]
/** Those that a program can reach here come first. */
const IN_ORDER = [
  "::1",
  "127.0.0.1",
  "0.0.0.0",
  "::",
  "::ffff:0.0.0.0",
  "fe80::5",
  "2001:db8::1",
  "192.0.2.5",
]
const FAR = "203.0.113.7"
const FOLDER = "/tmp"
const PATH = `${FOLDER}/service`
const EXITED = { kind: "exited", code: 0, status: 0 }
const CONNECTIONS = 100
/** Every connection that `images` makes: a letter for each process, which program of it that is, and what it says. */
const OF_IMAGES = [
  ["A", 1, "the first program, its child, and the one after it"],
  ["B", "none", "a child before exec"],
  ["B", 1, "the program of that child"],
  ["C", 1, "a spawned program"],
  ["A", 1, "another thread"],
  ["A", 2, "the second program"],
  ["A", 3, "the third program"],
] as const
interface FromImages {
  readonly pid: number
  readonly image: number | undefined
  readonly text: string
}
/** The same of those that a service has met. It may hear of two that connect at once in another order. */
function rowsOf(met: FromImages[]): unknown[] {
  const place = (text: string): number => OF_IMAGES.findIndex(([, , one]) => one === text)
  met.sort((one, two) => place(one.text) - place(two.text))
  const processes = Array.from(new Set(met.map(({ pid }) => pid)))
  return met.map(({ pid, image, text }) => ["ABC"[processes.indexOf(pid)], image ?? "none", text])
}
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

/** Another computer that sends everything back, and the names that lead to it. */
function farAway(asked: unknown[]) {
  const connect: NetConnect = async (target) => {
    asked.push(target)
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
    return { readable, writable, remote: { address: FAR, family: "IPv4", port: target.port } }
  }
  return { connect, resolve: new Names({ "far.test": { A: [FAR] } }).way.resolve! }
}

/** The next time that a server comes or goes. */
const change = (network: RuntimeNetwork): Promise<void> =>
  new Promise((resolve) => {
    const stop = network.subscribeListeners(() => {
      stop()
      resolve()
    })
  })
/** What the server on this port sends back, and how that ended. */
function answerTo(network: RuntimeNetwork, port: number, question: string): Promise<string> {
  const { route } = network.getListenerSnapshot().find((one) => one.route.port === port)!
  return new Promise((resolve) => {
    let answer = ""
    const line = network.resolveListener(route)!.connect(
      {
        data(bytes) {
          answer += textOf(bytes)
          if (answer !== question) return
          line!.close()
          resolve(answer)
        },
        end: () => resolve(`${answer}, and the end`),
        error: resolve,
      },
      {},
    )
    void line!.write(encoder.encode(question))
  })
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
  {
    name: "a service hears which program of a process has connected, whoever uses the connection later",
    right: OF_IMAGES,
    async got(place) {
      const listener = await listen(place)
      const seen: Promise<FromImages>[] = []
      const everyone = Promise.withResolvers<void>()
      new Service(listener.port, (client, { pid }, image) => {
        seen.push(client.text().then((text) => ({ pid, image, text })))
        if (seen.length === OF_IMAGES.length) everyone.resolve()
      })
      try {
        const { exit } = await place.runtime.run(IMAGES, [PATH], { env: ENV })
        if (exit?.kind !== EXITED.kind || exit.code !== 0) return exit
        // The last program may end before the service has met it.
        await everyone.promise
        return rowsOf(await Promise.all(seen))
      } finally {
        await end(listener)
      }
    },
  },
  {
    name: "process number 1 connects as the program that boot names",
    right: { pid: 1, isNamed: true, text: "init" },
    async got(place) {
      const listener = await listen(place)
      const met = Promise.withResolvers<{ pid: number; image: number | undefined; text: string }>()
      new Service(listener.port, async (client, { pid }, image) =>
        met.resolve({ pid, image, text: await client.text() }),
      )
      try {
        const system = await place.runtime.boot(IMAGES, { args: [PATH, "once", "init"], env: ENV })
        await system.result
        const { pid, image, text } = await met.promise
        return { pid, isNamed: image === system.initImageGeneration, text }
      } finally {
        await end(listener)
      }
    },
  },
  {
    name: "a page sees the server of a command come, talks to it, and sees it go",
    right: { isOfCommand: true, isItsChild: true, answer: "question", left: 0, last: "over" },
    async got({ runtime }) {
      const network = await runtime.network()
      const come = change(network)
      const command = runtime.run(DASH, ["-c", "echo $$; serves 3000; echo over"], { env: ENV })
      await come
      const { owner } = network.getListenerSnapshot()[0]!
      const gone = change(network)
      const answer = await answerTo(network, 3000, "question")
      await gone
      const left = network.getListenerSnapshot().length
      const [shell, last] = textOf((await command).stdout.bytes).split("\n")
      const { job, pid } = owner as { readonly job?: number; readonly pid?: number }
      return { isOfCommand: job === Number(shell), isItsChild: pid !== job, answer, left, last }
    },
  },
  {
    name: "a name has the same addresses in the same order for a program and for the page",
    right: [LOCALHOST, LOCALHOST, IN_ORDER, IN_ORDER],
    async got({ runtime }) {
      const { filesystem } = runtime
      const network = await runtime.network()
      const both = async (name: string): Promise<string[][]> => {
        const { stdout } = await runtime.run(ADDRESSES, [name], { env: ENV })
        const found = await network.lookup(name)
        return [textOf(stdout.bytes).trim().split("\n"), found.map(({ address }) => address)]
      }
      // With the file that every system has.
      const own = await filesystem.readText(HOSTS)
      const local = await both("localhost")
      const lines = IN_ORDER.toReversed().map((address) => `${address} all.test\n`)
      await filesystem.writeFile(HOSTS, lines.join(""))
      try {
        return local.concat(await both("all.test"))
      } finally {
        await filesystem.writeFile(HOSTS, own ?? "")
      }
    },
  },
  {
    name: "each thread of a command reaches another computer, and so does a program that a thread starts",
    right: [
      "main asks: found",
      "main: x",
      "thread asks: found",
      "thread: x",
      "child of a thread: x",
      "main again: x",
      "",
    ].join("\n"),
    async got({ runtime }) {
      const { stdout } = await runtime.run(CREW, [], { env: ENV, networkEgress: farAway([]) })
      return textOf(stdout.bytes)
    },
  },
  {
    name: "a command's child reaches another computer by its name, and the next command doesn't",
    right: {
      out: `far.test: 1, the last is ${FAR}\nnames: right\nover\n`,
      asked: [{ host: FAR, port: 443, names: ["far.test"] }],
      next: "far.test: Try again\nnames: right\n",
    },
    async got(place) {
      const asked: unknown[] = []
      const script = "names reach far.test 443; echo over"
      const { out } = await place.sh(script, { networkEgress: farAway(asked) })
      const { out: next } = await place.sh("names reach far.test 443")
      return { out, asked, next }
    },
  },
  {
    name: "a page sees the server of a command come, talks to it, and sees it go",
    right: { isOfCommand: true, isItsChild: true, answer: "question", left: 0, last: "over" },
    async got({ runtime }) {
      const network = await runtime.network()
      const come = change(network)
      const command = runtime.run(DASH, ["-c", "echo $$; serves 3000; echo over"], { env: ENV })
      await come
      const { owner } = network.getListenerSnapshot()[0]!
      const gone = change(network)
      const answer = await answerTo(network, 3000, "question")
      await gone
      const left = network.getListenerSnapshot().length
      const [shell, last] = textOf((await command).stdout.bytes).split("\n")
      const { job, pid } = owner as { readonly job?: number; readonly pid?: number }
      return { isOfCommand: job === Number(shell), isItsChild: pid !== job, answer, left, last }
    },
  },
]
