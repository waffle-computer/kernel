/**
 * What programs of a command see of other computers, through its `networkEgress`. The page plays the other computers. The
 * programs `libc-*` are older, and stand in `../../fixtures`.
 */
import type { NetworkEgress } from "../../../browser/net/outbound.ts"
import { LookupHint } from "../../../kernel/page/own/network/name-lookup.ts"
import { ENV, type PageCase, type Place, sleep, textOf } from "../../kernel/page/api/case.ts"
import { DatagramPeers } from "./datagram-peers.ts"
import { Elsewhere, MOST_ADDRESSES, type Question } from "./elsewhere.ts"
import { REFUSED } from "../../programs/sockets/refused.cases.ts"
import { refusing } from "./refusing.ts"

const BIN = "/usr/bin"
const DNS = `${BIN}/libc-dns`
const EGRESS = `${BIN}/libc-egress`
const SPAWNER = `${BIN}/libc-egress-spawner`
const UDP = `${BIN}/libc-udp-egress`
const DATAGRAMS = `${BIN}/outside-datagrams`
const WAYS = `${BIN}/ways`
const SAVES = `${BIN}/saves`
const REFUSED_PROGRAM = `${BIN}/refused`
const LAST_SAVE = 50
const HOSTS = "/etc/hosts"
const PEER = { host: "198.51.100.7", port: 7000 }
/** Every way to write an address of this computer, and the closest ones that aren't. */
const HERE =
  "127.0.0.1 127.0.0.2 127.255.255.254 0.0.0.0 ::1 :: ::ffff:127.0.0.1 ::ffff:127.0.0.2".split(" ")
const ELSEWHERE = "126.255.255.255 128.0.0.1 ::2 ::ffff:128.0.0.1 ::ffff:1.2.3.4".split(" ")
const NOBODYS_PORT = 7999
const MUCH = 5_000_000
const LOOK_MS = 5
const NO_DATAGRAMS = "programs can't send datagrams to other computers yet"

/** What a program prints, or all there is to say when it doesn't end with 0. */
async function printed(
  { runtime }: Place,
  program: string,
  args: readonly string[],
  networkEgress?: NetworkEgress,
): Promise<string> {
  const options = { env: ENV, ...(networkEgress && { networkEgress }) }
  const { exit, stdout, stderr } = await runtime.run(program, args, options)
  const [out, err] = [textOf(stdout.bytes), textOf(stderr.bytes)]
  return exit?.status === 0 && err === "" ? out : JSON.stringify({ out, err, exit })
}
/** The same for a script, whose last command waits for all that can still write. */
async function sorted(place: Place, script: string, networkEgress: NetworkEgress): Promise<string> {
  const { out, err } = await place.sh(`${script} | sort`, { networkEgress })
  return out + err
}
const lines = (...all: readonly string[]): string => all.map((line) => `${line}\n`).join("")
async function until(isSo: () => boolean): Promise<void> {
  while (!isSo()) await sleep(LOOK_MS)
}

/** Waits until all of them have ended. A question that nobody gives up ends too, after two seconds, but for another reason. */
async function areGivenUp(questions: readonly Question[]): Promise<boolean> {
  await until(() => questions.every(({ signal }) => signal.aborted))
  return questions.every(({ signal }) => (signal.reason as Error).name === "AbortError")
}

/** One `getaddrinfo`: name, family and `ai_flags`. */
type Query = readonly [name: string, family: 0 | 4 | 6, flags: number]
const MAPPED = LookupHint.V4Mapped
const ALL = LookupHint.V4Mapped | LookupHint.All
const WITHOUT_EFFECT = LookupHint.Passive | LookupHint.CanonName | LookupHint.NumericServ
const NO_HINT = 0x40
/** `getaddrinfo` reads a line in pieces of 511 bytes. */
const LONG_HOSTS = [
  "127.0.0.1 localhost",
  "::1 localhost",
  "192.0.2.5 mix.test",
  "fe80::5 mix.test",
  "2001:db8::5 mix.test",
  "::1 mix.test",
  "192.0.2.71 hash.test#comment",
  `x${" ".repeat(510)}192.0.2.73 split.test`,
  `192.0.2.74 ${"x".repeat(600)} long.test`,
  "192.0.2.75 nul.test\0 after.test",
  "fe80::7%3 scoped.test",
  "fe80::8%lan scoped.test",
  "fe80::8%lan badscope.test",
  "10.0.0.9 v4only.test",
]
  .concat(Array.from({ length: MOST_ADDRESSES + 1 }, (_, at) => `192.0.2.${100 + at} cap.host`))
  // Without an end of the line.
  .concat("192.0.2.77 eof.test")
  .join("\n")
const plain = (names: string): Query[] => names.split(" ").map((name) => [name, 0, 0])
const QUERIES: readonly Query[] = plain(
  "localhost mix.test hash.test split.test long.test nul.test after.test scoped.test badscope.test eof.test cap.host " +
    "fe80::1%1 fe80::1%eth0 fe80::1%4294967296 127.1 0x7f.1 4294967296 0:0:1:0:0:1:1:1 1:2:3:4:5:6:1.2.3.4 " +
    "::FFFF:1.2.3.4 1:2:3:4:5:6:7:: ::2:3:4:5:6:7:8 1:: :1:: 1:2:3:4:5:6:7:8:9 ::1.2.3.04 017.0x10.1 1.2.3.4.5 " +
    "a.test A.TEST. a..test many.test wide.test nx.test",
).concat([
  ["localhost", 4, 0],
  ["localhost", 6, MAPPED],
  ["mix.test", 4, 0],
  ["mix.test", 6, MAPPED],
  ["mix.test", 6, ALL],
  ["v4only.test", 6, 0],
  ["fe80::1%lo", 6, 0],
  ["fe80::1%1", 4, 0],
  ["a.test", 6, MAPPED],
  ["a.test", 6, ALL],
  ["many.test", 6, MAPPED],
  ["many.test", 6, ALL],
  ["wide.test", 4, 0],
  ["v4.test", 6, 0],
  ["127.1", 0, NO_HINT],
  ["127.1", 0, WITHOUT_EFFECT],
  ["a.test", 0, LookupHint.NumericHost],
])
/** As `libc-dns gai` prints it. */
async function pageRow(
  { runtime }: Place,
  [name, family, hints]: Query,
  egress: NetworkEgress,
): Promise<string> {
  const network = await runtime.network()
  try {
    const found = await network.lookup(name, { family, hints, egress })
    const all = found.map(({ address, family, scopeId }) => {
      if (family === 4) return ` ${address}`
      return ` [${address}${scopeId === undefined ? "" : `%${scopeId}`}]`
    })
    return `${name}:${all.join("")}`
  } catch (error) {
    return `${name}: ${(error as { code?: string }).code ?? String(error)}`
  }
}
/** Rows in which a program and the page differ, and how many rows there were. */
async function compared(
  place: Place,
  queries: readonly Query[],
  wayOf: (tag: string) => NetworkEgress,
): Promise<unknown> {
  const args = queries.flatMap(([name, family, flags]) => [name, `${family}`, `${flags}`])
  const [own, rows] = await Promise.all([
    printed(place, DNS, ["gai"].concat(args), wayOf("program")),
    Promise.all(queries.map((query) => pageRow(place, query, wayOf("page")))),
  ])
  const theirs = own.trimEnd().split("\n")
  const differ = rows.flatMap((row, at) => (row === theirs[at] ? [] : [[theirs[at], row]]))
  return [differ, theirs.length]
}

export const outsideCases: readonly PageCase[] = [
  {
    name: "the C library finds names, addresses and other records",
    right: {
      out: lines(
        "numeric v4: 192.0.2.1:80",
        "numeric v6: [2001:db8::1]:80",
        "passive: 0.0.0.0:8080 [::]:8080",
        "numerichost name: EAI_NONAME",
        "inet: 192.0.2.10",
        "inet6: [2001:db8::10]",
        "unspec: [2001:db8::10] 192.0.2.10",
        "addrconfig: [2001:db8::10] 192.0.2.10",
        "no aaaa: EAI_NODATA",
        "nxdomain: EAI_NONAME",
        "ptr: a.test domain",
        "no ptr: 192.0.2.99 domain",
        "no ptr namereqd: EAI_NONAME",
        "numeric: 192.0.2.10 53",
        "mx: 10 mail.mx.test",
        "txt: hello world",
        "gethostbyname a.test: 192.0.2.10",
        "gethostbyname nx.test: h_errno 1",
      ),
      // An address needs no question. Both families of a missing name, and one from `gethostbyname`.
      count: [0, 3],
    },
    async got(place) {
      const other = new Elsewhere()
      const out = await printed(place, DNS, ["lookup"], other.way("A"))
      return { out, count: other.count(["192.0.2.1", "nx.test"]) }
    },
  },
  {
    name: "a long answer comes over TCP, or whole in a datagram for whoever says that there is room",
    right: [
      "big: 6000\n",
      "udp: truncated from 127.0.0.1:53\nres_send: full length returned\n",
      // Each once more over TCP. `trunc` first asks by itself.
      [2, 3],
    ],
    async got(place) {
      const other = new Elsewhere()
      const way = other.way("A")
      const out: unknown[] = []
      for (const what of ["big", "trunc"]) out.push(await printed(place, DNS, [what], way))
      return out.concat([other.count(["big.test", "medium.test"])])
    },
  },
  {
    name: "a socket of IPv6 gets its answer from the address of IPv4 that it asked",
    right: "mapped: answered from ::ffff:127.0.0.1:53\n",
    got: (place) => printed(place, DNS, ["mapped"], new Elsewhere().way("A")),
  },
  {
    name: "without a name server and with a wrong answer a name can't be found now",
    right: [
      "a.test: EAI_AGAIN\n",
      "a.test: EAI_AGAIN\n",
      "mismatch.test: EAI_AGAIN\n",
      { asked: [0], isAsked: true },
    ],
    async got(place) {
      const other = new Elsewhere()
      const { connect } = other.way("A")
      const out: unknown[] = await Promise.all([
        printed(place, DNS, ["name", "a.test"]),
        printed(place, DNS, ["name", "a.test"], { connect: connect! }),
        printed(place, DNS, ["name", "mismatch.test"], other.way("B")),
      ])
      const isAsked = other.about("mismatch.test").length > 0
      return out.concat([{ asked: other.count(["a.test"]), isAsked }])
    },
  },
  {
    name: "/etc/hosts comes before the name server, and /etc/services has the ports",
    right: [
      "localhost: [::1] 127.0.0.1\n",
      "gethostbyname localhost: 127.0.0.1\n",
      lines(
        "ssh/tcp: 22",
        "domain/udp: 53",
        "443/tcp: https",
        "nosuch/tcp: none",
        "http service: 192.0.2.1:80",
      ),
      "override.test: 192.0.2.77\n",
      // The file has been replaced, so nobody here knows it any more.
      "localhost: EAI_NONAME\n",
      [0, 1],
    ],
    async got(place) {
      const other = new Elsewhere()
      const ask = (...args: string[]): Promise<string> => printed(place, DNS, args, other.way("A"))
      const out: unknown[] = [
        await ask("both", "localhost"),
        await ask("host", "localhost"),
        await ask("services"),
      ]
      await place.runtime.filesystem.writeFile(HOSTS, "192.0.2.77 override.test\n")
      out.push(await ask("name", "override.test"), await ask("name", "localhost"))
      return out.concat([other.count(["override.test", "localhost"])])
    },
  },
  {
    name: "two commands at once each ask their own name server",
    right: ["who.test: 192.0.2.1\n", "who.test: 192.0.2.2\n", [1, 1]],
    async got(place) {
      const other = new Elsewhere()
      const ask = ([tag, who]: readonly [string, string]): Promise<string> =>
        printed(place, DNS, ["name", "who.test"], other.way(tag, who))
      const out: unknown[] = await Promise.all(
        (
          [
            ["A", "192.0.2.1"],
            ["B", "192.0.2.2"],
          ] as const
        ).map(ask),
      )
      const count = ["A", "B"].map((tag) => other.about("who.test", tag).length)
      return out.concat([count])
    },
  },
  {
    name: "a question ends when the program that waits for the answer is killed",
    right: true,
    async got({ runtime }) {
      const other = new Elsewhere()
      const command = runtime.spawn(DNS, ["name", "slow.test"], { networkEgress: other.way("A") })
      while (other.about("slow.test").length === 0) await sleep(LOOK_MS)
      await command.kill()
      return areGivenUp(other.about("slow.test"))
    },
  },
  {
    name: "a question ends with the runtime",
    right: true,
    async got({ runtime }) {
      const other = new Elsewhere()
      const command = runtime.spawn(DNS, ["name", "slow.test"], { networkEgress: other.way("A") })
      command.result.catch(() => {})
      while (other.about("slow.test").length === 0) await sleep(LOOK_MS)
      await runtime.dispose()
      return areGivenUp(other.about("slow.test"))
    },
  },
  {
    name: "a program and the page find the same for every kind of name",
    right: [[], QUERIES.length],
    async got(place) {
      const other = new Elsewhere()
      await place.runtime.filesystem.writeFile(HOSTS, LONG_HOSTS)
      return compared(place, QUERIES, (tag) => other.way(tag))
    },
  },
  {
    name: "they also find the same order when datagrams reach other computers",
    right: [[], QUERIES.length],
    fails: NO_DATAGRAMS,
    async got(place) {
      const other = new Elsewhere()
      const { datagram } = new DatagramPeers().way
      await place.runtime.filesystem.writeFile(HOSTS, LONG_HOSTS)
      return compared(place, QUERIES, (tag) => ({ ...other.way(tag), datagram: datagram! }))
    },
  },
  {
    name: "a program and the page ask a failing name server equally often",
    // Three questions for each of the first names, and each question once more than it fails.
    right: [
      [[], 5],
      [6, 9, 12, 2, 6],
      [6, 9, 12, 2, 6],
    ],
    async got(place) {
      const other = new Elsewhere()
      const names = ["flaky1.test", "flaky2.test", "flaky3.test"]
      const failing = ["refused.test", "servfail.test"]
      const both = plain(names.join(" "))
      const only4 = names.concat(failing).map((name): Query => [name, 4, 0])
      // Each name in a program of its own, because every one takes seconds.
      const rows = await Promise.all(
        only4.map((query) => compared(place, [query], (tag) => other.way(tag))),
      )
      const again = new Elsewhere()
      const more = await Promise.all(
        both.map((query) => compared(place, [query], (tag) => again.way(tag))),
      )
      const differ = (rows.concat(more) as [unknown[], number][]).flatMap(([all]) => all)
      const count = (tag: string): number[] => {
        const [one, two] = [other.count(names, tag), again.count(names, tag)]
        return one.map((first, at) => first + two[at]!).concat(other.count(failing, tag))
      }
      return [[differ, only4.length], count("program"), count("page")]
    },
  },
  {
    name: "children have the way of their command, through spawn, exec and fork",
    right: [
      "connect: A\n",
      "connect: A\n",
      "fork-child: A\nconnect: A\nfork: ok\n",
      // The one in the middle has ended before, or has become another program.
      "connect: A\nreaped\n",
      "connect: A\nconnect: A\n",
      Array(7).fill({ ...PEER, tag: "A" }),
    ],
    async got(place) {
      const other = new Elsewhere()
      const way = other.way("A")
      return [
        await printed(place, SPAWNER, [EGRESS, "connect"], way),
        await printed(place, EGRESS, ["exec", EGRESS, "exec", EGRESS, "connect"], way),
        await printed(place, EGRESS, ["fork", EGRESS], way),
        await sorted(place, `${EGRESS} reap ${EGRESS} fork-exec ${EGRESS}`, way),
        await sorted(place, `${EGRESS} fork-exec ${EGRESS} ${EGRESS}`, way),
        other.targets,
      ]
    },
  },
  {
    name: "a connection goes on in a child when the program that made it has ended",
    right: ["A ping\n", 1],
    async got(place) {
      const other = new Elsewhere()
      return [await sorted(place, `${WAYS} inherit`, other.way("A")), other.targets.length]
    },
  },
  {
    name: "the way of a command stays when its first program has ended, and another command has none",
    right: {
      before: 0,
      other: "connect: Network unreachable\n",
      out: "alone\nA ping\n",
      status: 0,
      targets: 1,
    },
    async got(place) {
      const elsewhere = new Elsewhere()
      const { runtime } = place
      const go = "/tmp/go"
      const alone = Promise.withResolvers<void>()
      const command = runtime.run(WAYS, ["late", go], {
        env: ENV,
        networkEgress: elsewhere.way("A"),
        stdout: { onChunk: () => void alone.resolve() },
      })
      await alone.promise
      const before = elsewhere.targets.length
      const { out: other } = await place.sh(`${WAYS} inherit; true`)
      await runtime.filesystem.writeFile(go, "")
      const { exit, stdout } = await command
      const targets = elsewhere.targets.length
      return { before, other, out: textOf(stdout.bytes), status: exit?.status, targets }
    },
  },
  {
    name: "two commands at once each connect in their own way",
    right: ["connect: A\n", "connect: B\n", ["A", "B"]],
    async got(place) {
      const other = new Elsewhere()
      const connect = (tag: string): Promise<string> =>
        printed(place, SPAWNER, [EGRESS, "connect"], other.way(tag))
      const out: unknown[] = await Promise.all([connect("A"), connect("B")])
      return out.concat([other.targets.map(({ tag }) => tag).toSorted()])
    },
  },
  {
    name: "a program whose request another computer refuses gets the answer and then the reset, as on Linux",
    right: REFUSED,
    async got(place) {
      const scenes = Object.keys(REFUSED).map(async (scene) => {
        const args = [scene, PEER.host]
        return [scene, await printed(place, REFUSED_PROGRAM, args, { connect: refusing })] as const
      })
      return Object.fromEntries(await Promise.all(scenes))
    },
  },
  {
    name: "whatever address of this computer a program names, the page is not asked to connect there",
    right: [HERE.map((host) => `${host}: Connection refused\n`).join(""), [], ELSEWHERE.length],
    async got(place) {
      const other = new Elsewhere()
      const way = other.way("A")
      const to = (hosts: readonly string[]): Promise<string> =>
        printed(place, WAYS, ["to", `${NOBODYS_PORT}`].concat(hosts), way)
      const here = await to(HERE)
      const asked = other.targets.slice()
      await to(ELSEWHERE)
      return [here, asked, other.targets.length]
    },
  },
  {
    name: "a mapped address is treated as its IPv4 one",
    right: ["::ffff:0.0.0.0: Connection refused\n", []],
    async got(place) {
      const other = new Elsewhere()
      const args = ["to", `${NOBODYS_PORT}`, "::ffff:0.0.0.0"]
      return [await printed(place, WAYS, args, other.way("A")), other.targets]
    },
  },
  {
    name: "a program sends much to another computer and reads it back, and ends its side first",
    right: `A ${MUCH} back, right\n`,
    got: (place) => printed(place, WAYS, ["much", `${MUCH}`], new Elsewhere().way("A")),
  },
  {
    // On Linux a socket has a real address once it is connected to another computer, so `echo` and `leave` of the C program fail
    // there. Here it keeps the wildcard, as `docs/host-abi.md` says.
    name: "datagrams go to another computer and come back",
    right: ["echo: ok\n", "nonblock: ok\n", "inherit: right\n", [4, 4, 4]],
    fails: NO_DATAGRAMS,
    async got(place) {
      const { way, opened } = new DatagramPeers()
      return [
        await printed(place, UDP, ["echo"], way),
        await printed(place, UDP, ["nonblock"], way),
        await printed(place, DATAGRAMS, ["inherit"], way),
        opened.map(({ family }) => family),
      ]
    },
  },
  {
    name: "the last close of a socket ends its way for datagrams, and so does the end of the program",
    right: ["release: ok\n", "leave: ok\n", 3],
    fails: NO_DATAGRAMS,
    async got(place) {
      const { way, opened } = new DatagramPeers()
      const out: unknown[] = [
        await printed(place, UDP, ["release"], way),
        await printed(place, UDP, ["leave"], way),
      ]
      await until(() => opened.every(({ isClosed }) => isClosed))
      return out.concat(opened.length)
    },
  },
  {
    // The order is a rule of this kernel. On Linux they may arrive in another one.
    name: "datagrams that can't leave yet fill the socket, and then leave in order",
    right: { status: 0, isFull: true, isInOrder: true },
    fails: NO_DATAGRAMS,
    async got({ runtime }) {
      const peers = new DatagramPeers()
      peers.hold()
      const { exit, stdout } = await runtime.run(DATAGRAMS, ["full"], {
        env: ENV,
        networkEgress: peers.way,
        // The program says that it is full.
        stdout: { onChunk: () => void peers.letGo() },
      })
      const count = Number(/full after (\d+)/.exec(textOf(stdout.bytes))?.[1])
      if (count > 0) await until(() => peers.left.length > count)
      const wanted = Array.from({ length: count }, (_, at) => `${at}`).concat("last")
      const isInOrder = JSON.stringify(peers.left) === JSON.stringify(wanted)
      return { status: exit?.status, isFull: count > 0, isInOrder }
    },
  },
  {
    name: "a socket that has no room loses whole datagrams",
    right: "burst: some are lost, and each is whole\n",
    fails: NO_DATAGRAMS,
    got: (place) => printed(place, DATAGRAMS, ["burst"], new DatagramPeers().way),
  },
  {
    name: "a program that watches a folder sees the last file that the page saves, and never an older one again",
    right: [`ready\n${LAST_SAVE}, 0 came back\n`, 0, `${LAST_SAVE}`],
    async got({ runtime }) {
      const [folder, name] = ["/tmp/app", "main.ts"]
      const path = `${folder}/${name}`
      await runtime.filesystem.mkdirp(folder)
      const ready = Promise.withResolvers<void>()
      const program = runtime.run(SAVES, [folder, name, `${LAST_SAVE}`], {
        env: ENV,
        stdout: { onChunk: () => void ready.resolve() },
      })
      await ready.promise
      for (let save = 1; save <= LAST_SAVE; save++)
        await runtime.filesystem.writeFile(path, `${save}`)
      const { exit, stdout } = await program
      return [
        textOf(stdout.bytes),
        exit?.status,
        textOf((await runtime.filesystem.readFile(path))!),
      ]
    },
  },
]
