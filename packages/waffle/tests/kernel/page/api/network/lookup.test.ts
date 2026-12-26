/**
 * `network().lookup` finds the addresses of a name as `getaddrinfo` does in a program: an address as it is, then
 * `/etc/hosts`, then whoever `egress.resolve` asks, in the order of musl.
 */
import { afterAll, afterEach, expect, test } from "bun:test"
import { AsRoot } from "../../../../../kernel/page/own/as-root.ts"
import { addNameFiles } from "../../../../../kernel/page/own/name-files.ts"
import { LookupHint } from "../../../../../kernel/page/own/network/name-lookup.ts"
import type { NetworkEgress } from "../../../../../browser/net/outbound.ts"
import {
  LookupErrorCode,
  type RuntimeNetwork,
  RuntimeNetworkLookupError,
  type RuntimeNetworkLookupOptions,
  type RuntimeNetworkLookupResult,
} from "../../../../../kernel/page/types/network.ts"
import { Rcode, RrType } from "../../../../dns-lab.ts"
import { isInRust } from "../../../core/files.ts"
import type { FileRuntime } from "../files/file-runtime.ts"
import { endAll, start } from "../rooted/product.ts"
import { Names, type Zone } from "./names.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

const HOSTS = "/etc/hosts"
const HERE4 = { address: "127.0.0.1", family: 4 } as const
const HERE6 = { address: "::1", family: 6 } as const
/** `MAXADDRS` of musl. */
const MOST = 48
const MIB = 1 << 20
/** For a lookup that nobody answers, which ends after five seconds. */
const LIMIT_MS = 20_000

const v4 = (address: string): RuntimeNetworkLookupResult => ({ address, family: 4 })
const v6 = (address: string): RuntimeNetworkLookupResult => ({ address, family: 6 })
/** So many addresses, 192.0.2.100 and those after it. */
const many = (count: number): string[] =>
  Array.from({ length: count }, (_, at) => `192.0.2.${100 + at}`)

const ZONE: Zone = {
  "a.test": { A: ["192.0.2.10"], AAAA: ["2001:db8::10"] },
  "v4.test": { A: ["192.0.2.11"] },
  "empty.test": {},
  "silent.test": { isSilent: true },
  "refused.test": { rcode: Rcode.Refused },
  "broken.test": { rcode: Rcode.ServFail },
  "many.test": { A: many(MOST), AAAA: ["2001:db8::30"] },
  "wide.test": { A: many(MOST + 1) },
  "once.test": { A: ["192.0.2.33"], failures: 1 },
  "twice.test": { A: ["192.0.2.34"], failures: 2 },
  "thrice.test": { A: ["192.0.2.35"], failures: 3 },
}

interface World extends FileRuntime {
  readonly network: RuntimeNetwork
  readonly names: Names
  /** With the way to `names`. */
  find(name: string, options?: RuntimeNetworkLookupOptions): Promise<RuntimeNetworkLookupResult[]>
}
/** With `hosts` in `/etc/hosts`, or with what every system has there. */
async function world(hosts?: string): Promise<World> {
  const all = await start()
  if (hosts === undefined) await addNameFiles(new AsRoot(all.files))
  else await all.filesystem.writeFile(HOSTS, hosts)
  const network = await all.runtime.network()
  const names = new Names(ZONE)
  const find: World["find"] = (name, options) =>
    network.lookup(name, { egress: names.way, ...options })
  return { ...all, network, names, find }
}
/** The code that a lookup fails with. */
async function codeOf(lookup: Promise<unknown>): Promise<string> {
  const error = await lookup.catch((reason: unknown) => reason)
  if (error instanceof RuntimeNetworkLookupError) return error.code
  throw new Error(`no lookup error: ${String(error)}`)
}
/** Until so many questions about this name have been asked. */
async function asked(names: Names, name: string, count: number): Promise<void> {
  while (names.about(name).length < count) await Bun.sleep(1)
}

test("localhost comes from /etc/hosts, in the order of musl, and nobody is asked", async () => {
  const { find, names } = await world()
  expect(await find("localhost")).toEqual([HERE6, HERE4])
  expect(await find("localhost", { family: 4 })).toEqual([HERE4])
  expect(await find("localhost", { family: 6 })).toEqual([HERE6])
  expect(await codeOf(find("ip6-loopback", { family: 4 }))).toBe(LookupErrorCode.NoData)
  expect(names.asked).toEqual([])
})
test("what /etc/hosts says now counts, and a name that isn't there is asked for", async () => {
  const { find, filesystem, names } = await world()
  const lines = [
    "# of the lab",
    "10.0.0.5\tbox box.lan # comment box-not",
    " 10.0.0.6 box",
    "2001:db8::5 box",
    "not-an-address box",
    "",
  ]
  await filesystem.writeFile(HOSTS, lines.join("\n"))
  expect(await find("box")).toEqual([v6("2001:db8::5"), v4("10.0.0.5")])
  expect(await find("box.lan", { family: 4 })).toEqual([v4("10.0.0.5")])
  expect(names.asked).toEqual([])
  expect(await codeOf(find("localhost"))).toBe(LookupErrorCode.NoName)
  expect(names.asked.map(({ name, type }) => [name, type])).toEqual([
    ["localhost", RrType.A],
    ["localhost", RrType.AAAA],
  ])
})
test("without a file /etc/hosts that can be opened, the lookup goes on", async () => {
  const { find, filesystem } = await world("")
  await filesystem.remove(HOSTS)
  expect(await find("v4.test")).toEqual([v4("192.0.2.11")])
  await filesystem.mkdirp(HOSTS)
  expect(await find("v4.test")).toEqual([v4("192.0.2.11")])
  await filesystem.remove("/etc")
  await filesystem.writeFile("/etc", "a file")
  expect(await find("v4.test")).toEqual([v4("192.0.2.11")])
})
test("/etc/hosts is read as musl's fgets and strstr read it, up to 48 lines and 1 MiB", async () => {
  const lines = [
    "192.0.2.71 hash.test#comment",
    `x${" ".repeat(510)}192.0.2.73 split.test`,
    `192.0.2.74 ${"x".repeat(600)} long.test`,
    "192.0.2.75 nul.test\0 after.test",
    "fe80::7%3 scoped.test",
    "fe80::8%lan scoped.test",
    "fe80::8%lan badscope.test",
  ].concat(many(MOST + 1).map((address) => `${address} cap.host`))
  // No newline follows the last name, so musl never finds it.
  const { find, filesystem, names } = await world(lines.concat("192.0.2.77 eof.test").join("\n"))
  expect(await find("hash.test")).toEqual([v4("192.0.2.71")])
  expect(await find("split.test")).toEqual([v4("192.0.2.73")])
  expect(await find("scoped.test")).toEqual([{ ...v6("fe80::7"), scopeId: 3 }])
  expect(await codeOf(find("badscope.test"))).toBe(LookupErrorCode.NoData)
  expect(await find("cap.host")).toEqual(many(MOST).map(v4))
  const missed = ["long.test", "nul.test", "after.test", "eof.test"]
  for (const name of missed) expect(await codeOf(find(name))).toBe(LookupErrorCode.NoName)
  expect(names.asked.map(({ name }) => name)).toEqual(missed.flatMap((name) => [name, name]))
  const first = "192.0.2.90 big.host\n"
  await filesystem.writeFile(HOSTS, first.padEnd(MIB, "#"))
  expect(await find("big.host")).toEqual([v4("192.0.2.90")])
  await filesystem.writeFile(HOSTS, first.padEnd(MIB + 1, "#"))
  expect(await codeOf(find("big.host"))).toBe(LookupErrorCode.System)
})

test("answers of other computers come for each family, through the way of this lookup", async () => {
  const { find, names, network } = await world()
  expect(await find("a.test")).toEqual([v6("2001:db8::10"), v4("192.0.2.10")])
  expect(await find("A.TEST.", { family: 4 })).toEqual([v4("192.0.2.10")])
  expect(await find("a.test", { family: 6 })).toEqual([v6("2001:db8::10")])
  expect(names.asked.map(({ type }) => type)).toEqual([
    RrType.A,
    RrType.AAAA,
    RrType.A,
    RrType.AAAA,
  ])
  expect(await codeOf(find("v4.test", { family: 6 }))).toBe(LookupErrorCode.NoData)
  expect(await codeOf(find("empty.test"))).toBe(LookupErrorCode.NoData)
  const others = new Names({ "a.test": { A: ["192.0.2.99"] } })
  const both = [network.lookup("a.test", { egress: others.way }), find("a.test", { family: 4 })]
  expect(await Promise.all(both)).toEqual([[v4("192.0.2.99")], [v4("192.0.2.10")]])
})
test("there are at most 48 answers, and those of IPv6 come first, so the only one stays", async () => {
  const { find } = await world()
  const only = v6("2001:db8::30")
  const mapped = many(MOST - 1).map((address) => v6(`::ffff:${address}`))
  const { V4Mapped, All } = LookupHint
  expect(await find("many.test")).toEqual([only].concat(many(MOST - 1).map(v4)))
  expect(await find("many.test", { family: 4 })).toEqual(many(MOST).map(v4))
  expect(await find("many.test", { family: 6, hints: V4Mapped })).toEqual([only])
  expect(await find("many.test", { family: 6, hints: V4Mapped | All })).toEqual(
    [only].concat(mapped),
  )
  expect(await find("wide.test")).toEqual(many(MOST).map(v4))
})
test("hints work as in musl, and unknown ones are refused", async () => {
  const { find, names } = await world()
  const { V4Mapped, AddrConfig, All, NumericHost, Passive, CanonName, NumericServ } = LookupHint
  const hints = V4Mapped | AddrConfig
  expect(await find("v4.test", { family: 6, hints })).toEqual([v6("::ffff:192.0.2.11")])
  expect(await find("a.test", { family: 6, hints })).toEqual([v6("2001:db8::10")])
  expect(await find("a.test", { family: 6, hints: hints | All })).toEqual([
    v6("2001:db8::10"),
    v6("::ffff:192.0.2.10"),
  ])
  // It is only for lookups of IPv6.
  expect(await find("v4.test", { hints })).toEqual([v4("192.0.2.11")])
  const before = names.asked.length
  expect(await codeOf(find("a.test", { hints: NumericHost }))).toBe(LookupErrorCode.NoName)
  expect(names.asked.length).toBe(before)
  expect(await find("127.1", { hints: Passive | CanonName | NumericServ })).toEqual([HERE4])
  // Also bits that a number of 32 bits would lose.
  for (const wrong of [0x40, 2 ** 31, 2 ** 32, 2 ** 32 + V4Mapped, 2 ** 52])
    expect(await codeOf(find("127.1", { hints: wrong }))).toBe(LookupErrorCode.BadFlags)
})

/** Each text and what comes of it. */
const ADDRESSES: Readonly<Record<string, string>> = {
  "127.1": "127.0.0.1",
  "0x7f.0.0.1": "127.0.0.1",
  "0x7f.1": "127.0.0.1",
  "017.0.0.1": "15.0.0.1",
  // `strtoul` stops at the largest number that it has, and one part alone fills all four bytes.
  "4294967296": "255.255.255.255",
  "::FFFF:1.2.3.4": "::ffff:1.2.3.4",
  "2001:DB8:0:0:0:0:0:1": "2001:db8::1",
  // The first of the longest rows of zeros becomes "::".
  "0:0:1:0:0:1:1:1": "::1:0:0:1:1:1",
  "1:0:0:1:0:0:1:1": "1::1:0:0:1:1",
  "1:2:3:4:5:6:1.2.3.4": "1:2:3:4:5:6:102:304",
  "::ffff:0:1": "::ffff:0.0.0.1",
}
test("an address is read and written as musl does it, and nobody is asked for it", async () => {
  const { find, names } = await world()
  for (const [text, address] of Object.entries(ADDRESSES))
    expect([text, (await find(text))[0]!.address]).toEqual([text, address])
  expect(await codeOf(find("10.0.0.1", { family: 6 }))).toBe(LookupErrorCode.NoData)
  expect(await codeOf(find("::1", { family: 4 }))).toBe(LookupErrorCode.NoData)
  const { NumericHost: hints } = LookupHint
  for (const name of ["1.2.3.4.5", "08.1", "0x", "1::2::3", "::1.2.3.04"])
    expect([name, await codeOf(find(name, { hints }))]).toEqual([name, LookupErrorCode.NoName])
  expect(names.asked).toEqual([])
  // This one is a name.
  expect(await codeOf(find("192.0.2.300"))).toBe(LookupErrorCode.NoName)
  expect(names.about("192.0.2.300").length).toBe(2)
})
test("an address of IPv6 keeps the number of its zone, and any other zone is refused", async () => {
  const { find, names } = await world()
  expect(await find("fe80::1%1")).toEqual([{ ...v6("fe80::1"), scopeId: 1 }])
  expect(await find("FE80::1%004294967295")).toEqual([{ ...v6("fe80::1"), scopeId: 4294967295 }])
  expect(await find("fe80::1%0")).toEqual([v6("fe80::1")])
  for (const zone of ["eth0", "", "1x", "+1", "4294967296"])
    expect([zone, await codeOf(find(`fe80::1%${zone}`))]).toEqual([zone, LookupErrorCode.NoName])
  expect(await codeOf(find("fe80::1%1", { family: 4 }))).toBe(LookupErrorCode.NoData)
  expect(names.asked).toEqual([])
})
test("a name with a NUL in it, and one that is too long, is nobody's", async () => {
  const { find, names } = await world("192.0.2.75 nul.test\n")
  const wrong = ["::1\0tail", "127.0.0.1\0", "nul.test\0", "\0nul.test", "a.test\0x"]
  for (const name of wrong.concat("a".repeat(255)))
    for (const hints of [0, LookupHint.NumericHost])
      expect([name, await codeOf(find(name, { hints }))]).toEqual([name, LookupErrorCode.NoName])
  expect(await codeOf(find("a..test"))).toBe(LookupErrorCode.NoName)
  expect(names.asked).toEqual([])
  expect(await find("nul.test")).toEqual([v4("192.0.2.75")])
})
test("addresses that a program could reach come first", async () => {
  const { network } = await world("192.0.2.5 mix.test\nfe80::5 mix.test\n::1 mix.test\n")
  const [here, near, far] = [v6("::1"), v6("fe80::5"), v4("192.0.2.5")]
  expect(await network.lookup("mix.test")).toEqual([here, near, far])
  // With a way out for datagrams, the source of the last one is of the same kind as itself.
  const datagram = { open: () => Promise.reject(new Error("nobody opens it")) }
  expect(await network.lookup("mix.test", { egress: { datagram } })).toEqual([here, far, near])
  expect(await network.lookup("mix.test", { family: 4 })).toEqual([far])
})
test("of the addresses of this computer, those that a socket has itself come first", async () => {
  const hosts =
    "::ffff:127.0.0.2 here.test\n127.0.0.2 here.test\n127.0.0.1 here.test\n::1 here.test\n"
  const { network } = await world(hosts)
  const found = await network.lookup("here.test")
  // A program gets them like this too: its socket of IPv6 has the address ::ffff:127.0.0.1 when it talks to the mapped one.
  const right = [v6("::1"), v4("127.0.0.1"), v6("::ffff:127.0.0.2"), v4("127.0.0.2")]
  // With the core in TypeScript it has ::1.
  const older = [v6("::1"), v4("127.0.0.1"), v4("127.0.0.2"), v6("::ffff:127.0.0.2")]
  expect(found).toEqual(isInRust() ? right : older)
})
test("the addresses that stand for every one of this computer lead here too, also in the form for IPv6", async () => {
  const { network } = await world(
    "::ffff:0.0.0.0 any.test\n2001:db8::1 any.test\n:: any.test\n0.0.0.0 any.test\n",
  )
  const right = [v6("::ffff:0.0.0.0"), v4("0.0.0.0"), v6("::"), v6("2001:db8::1")]
  const older = [v4("0.0.0.0"), v6("::"), v6("::ffff:0.0.0.0"), v6("2001:db8::1")]
  expect(await network.lookup("any.test")).toEqual(isInRust() ? right : older)
})

test(
  "a failure says what getaddrinfo would",
  async () => {
    const { find, network } = await world()
    const missing: unknown = await find("missing.test").catch((reason: unknown) => reason)
    expect(missing).toMatchObject({
      name: "RuntimeNetworkLookupError",
      code: LookupErrorCode.NoName,
      syscall: "getaddrinfo",
      hostname: "missing.test",
    })
    const failing = { resolve: () => Promise.reject(new Error("nobody is there")) }
    const throwing = {
      resolve: () => {
        throw new Error("at once")
      },
    }
    const lost = [
      network.lookup("a.test"),
      find("a.test", { egress: {} }),
      find("a.test", { egress: failing }),
      find("a.test", { egress: throwing }),
      find("refused.test"),
      find("broken.test"),
      find("silent.test"),
    ].map(codeOf)
    expect(new Set(await Promise.all(lost))).toEqual(new Set([LookupErrorCode.Again]))
  },
  LIMIT_MS,
)
test("a wrong value is a TypeError", async () => {
  const { network } = await world()
  const wrong: readonly unknown[][] = [
    [""],
    [7],
    ["localhost", null],
    ["localhost", { family: 5 }],
    ["localhost", { hints: -1 }],
    ["localhost", { hints: 0.5 }],
    ["localhost", { egress: 1 }],
    ["localhost", { egress: { resolve: 1 } }],
    ["localhost", { egress: { connect: 1 } }],
    ["localhost", { signal: {} }],
  ]
  for (const given of wrong) {
    const work = Reflect.apply(network.lookup, undefined, given) as Promise<unknown>
    expect([given, (await work.catch((reason: unknown) => reason)) instanceof TypeError]).toEqual([
      given,
      true,
    ])
  }
})
test(
  "a question that fails is asked again at once, twice in each of two rounds",
  async () => {
    const { find, names } = await world()
    const all = ["once.test", "twice.test", "thrice.test"]
    const found = await Promise.all(all.map((name) => find(name, { family: 4 })))
    expect(found).toEqual([[v4("192.0.2.33")], [v4("192.0.2.34")], [v4("192.0.2.35")]])
    // `dns-send.test.ts` says in which round.
    expect(all.map((name) => names.about(name).length)).toEqual([2, 3, 4])
  },
  LIMIT_MS,
)

test("an abort ends the lookup with its reason, and the questions too", async () => {
  const { find, names } = await world()
  const abort = new AbortController()
  const reason = new Error("the caller has gone")
  const lookup = find("silent.test", { signal: abort.signal })
  await asked(names, "silent.test", 2)
  abort.abort(reason)
  await expect(lookup).rejects.toBe(reason)
  expect(names.asked.map(({ signal }) => signal.aborted)).toEqual([true, true])
  // Whatever the lookup would have said, and also when nobody would be asked.
  for (const name of ["a.test", "127.0.0.1", "fe80::1%1", "localhost", "a".repeat(300)])
    await expect(find(name, { signal: abort.signal })).rejects.toBe(reason)
  await expect(find("::1", { hints: 0x40, signal: abort.signal })).rejects.toBe(reason)
  expect(names.asked.length).toBe(2)
})
test("whoever is asked may abort the lookup and throw, and nothing else hears of that", async () => {
  const unhandled: unknown[] = []
  const record = (reason: unknown): void => void unhandled.push(reason)
  process.on("unhandledRejection", record)
  const { find } = await world()
  const abort = new AbortController()
  const reason = new Error("not this one")
  const resolve = (): never => {
    abort.abort(reason)
    throw new Error("at once")
  }
  await expect(find("a.test", { egress: { resolve }, signal: abort.signal })).rejects.toBe(reason)
  await Bun.sleep(50)
  process.off("unhandledRejection", record)
  expect(unhandled).toEqual([])
})
test("the end of the runtime ends every lookup and its questions, and none begins", async () => {
  const { find, names, runtime, network } = await world()
  const lookup = find("silent.test")
  lookup.catch(() => {})
  await asked(names, "silent.test", 2)
  await runtime.dispose()
  await expect(lookup).rejects.toThrow("Runtime is disposed")
  expect(names.asked.every(({ signal }) => signal.aborted)).toBe(true)
  await expect(network.lookup("localhost")).rejects.toThrow("Runtime is disposed")
})
test("an option can end the runtime while it is read", async () => {
  const { runtime, network } = await world()
  const options = {
    get family(): 0 {
      void runtime.dispose()
      return 0
    },
  }
  await expect(network.lookup("localhost", options)).rejects.toThrow("Runtime is disposed")
})
test("the caller may change what it gets", async () => {
  const { find } = await world()
  const [first, second] = [await find("localhost"), await find("localhost")]
  first.splice(0, 1, v6("changed"))
  second[0]!.address = "changed too"
  expect(await find("localhost")).toEqual([HERE6, HERE4])
})

/** A way whose answer comes when the test says so. */
function held(names: Names): { readonly way: NetworkEgress; release: () => void } {
  const gate = Promise.withResolvers<void>()
  const resolve: NetworkEgress["resolve"] = async (message, signal) => {
    const answer = await names.way.resolve!(message, signal)
    await gate.promise
    return answer
  }
  return { way: { resolve }, release: () => gate.resolve() }
}
async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn++) await Promise.resolve()
}
const isPending = (work: Promise<unknown>): boolean => Bun.peek.status(work) === "pending"

/** Between the answer and the moment in which the caller hears of it there are some turns. An end in each of them counts. */
test("an abort counts as long as the caller has heard nothing", async () => {
  const { network } = await world()
  const reason = new Error("late")
  let between = 0
  for (; ; between++) {
    const names = new Names(ZONE)
    const { way, release } = held(names)
    const abort = new AbortController()
    const lookup = network.lookup("a.test", { family: 4, egress: way, signal: abort.signal })
    lookup.catch(() => {})
    await asked(names, "a.test", 1)
    release()
    await turns(between)
    if (!isPending(lookup)) {
      expect(await lookup).toEqual([v4("192.0.2.10")])
      break
    }
    abort.abort(reason)
    await expect(lookup).rejects.toBe(reason)
  }
  expect(between).toBeGreaterThan(0)
})
test("so does the end of the runtime", async () => {
  let between = 0
  for (; ; between++) {
    const { network, runtime } = await world()
    const names = new Names(ZONE)
    const { way, release } = held(names)
    const lookup = network.lookup("a.test", { family: 4, egress: way })
    lookup.catch(() => {})
    await asked(names, "a.test", 1)
    release()
    await turns(between)
    if (!isPending(lookup)) break
    const end = runtime.dispose()
    expect(Bun.peek.status(lookup)).toBe("rejected")
    await expect(lookup).rejects.toThrow("Runtime is disposed")
    await end
  }
  expect(between).toBeGreaterThan(0)
})
