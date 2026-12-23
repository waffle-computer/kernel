import { expect, test } from "bun:test"
import { readAddressAnswers } from "../browser/net/dns-message.js"
import { HINT_ADDRESSES, HINT_NAMES_PER_ADDRESS, NameHints } from "../browser/net/name-hints.js"
import type { NetworkEgress } from "../browser/net/outbound.js"
import {
  encodeName,
  ipv4,
  ipv6,
  query,
  Rcode,
  responseWith,
  RrType,
  truncated,
  type Rr,
} from "./dns-lab.js"
const MINUTE = 60
const SECOND_MS = 1000

const a = (name: string, address: string, ttl = MINUTE): Rr => ({
  name,
  type: RrType.A,
  ttl,
  data: ipv4(address),
})
const aaaa = (name: string, address: string, ttl = MINUTE): Rr => ({
  name,
  type: RrType.AAAA,
  ttl,
  data: ipv6(address),
})
const cname = (name: string, target: string, ttl = MINUTE): Rr => ({
  name,
  type: RrType.CNAME,
  ttl,
  data: encodeName(target),
})

/** A record set for `name`'s A question, as one response. */
const answered = (name: string, records: readonly Rr[], type: number = RrType.A, rcode?: number) =>
  readAddressAnswers(responseWith(query(name, type), records, rcode))

/** A hint set on a clock the test moves. */
function clocked() {
  let now = 0
  const hints = new NameHints(() => now)
  return { hints, advance: (ms: number) => (now += ms) }
}

test("an answer names its question's addresses at the end of the validated CNAME chain", () => {
  expect(answered("WWW.Example.test", [a("www.example.test", "93.184.216.34")])).toEqual({
    name: "www.example.test",
    answers: [{ address: "93.184.216.34", ttlSeconds: MINUTE }],
  })
  expect(answered("v6.test", [aaaa("v6.test", "2001:4860:0:0:0:0:0:8888")], RrType.AAAA)).toEqual({
    name: "v6.test",
    answers: [{ address: "2001:4860::8888", ttlSeconds: MINUTE }],
  })
  // Each address lasts as long as the shortest TTL on its path; records off the chain's end, or of
  // another type or class, add nothing.
  const chained = answered("www.test", [
    cname("www.test", "edge.test", 300),
    cname("edge.test", "host.cdn.test", 30),
    a("host.cdn.test", "8.8.8.8", 120),
    a("host.cdn.test", "8.8.4.4", 10),
    a("edge.test", "1.1.1.1"),
    aaaa("host.cdn.test", "2001:4860::8888"),
    { ...a("host.cdn.test", "9.9.9.9"), qclass: 3 },
  ])
  expect(chained).toEqual({
    name: "www.test",
    answers: [
      { address: "8.8.8.8", ttlSeconds: 30 },
      { address: "8.8.4.4", ttlSeconds: 10 },
    ],
  })
  // RFC 2181 §8: a TTL with its top bit set counts as zero.
  expect(answered("big.test", [a("big.test", "8.8.8.8", 0x80000000)])?.answers).toEqual([
    { address: "8.8.8.8", ttlSeconds: 0 },
  ])
})

test("invalid chains, other questions and unreadable answers give no hints", () => {
  const hops = (count: number) =>
    Array.from({ length: count }, (_, hop) => cname(`h${hop}.test`, `h${hop + 1}.test`))
  expect(answered("h0.test", hops(8).concat([a("h8.test", "8.8.8.8")]))?.answers).toHaveLength(1)
  for (const records of [
    hops(9).concat([a("h9.test", "8.8.8.8")]),
    [cname("h0.test", "h1.test"), cname("h1.test", "h0.test")],
    [cname("h0.test", "h1.test"), cname("h0.test", "h2.test"), a("h1.test", "8.8.8.8")],
    [{ ...cname("h0.test", "h1.test"), qclass: 3 }, a("h1.test", "8.8.8.8")],
    [{ ...a("h0.test", "8.8.8.8"), data: [8, 8, 8] }],
  ])
    expect(answered("h0.test", records)).toBeUndefined()
  expect(answered("gone.test", [], RrType.A, Rcode.NxDomain)).toBeUndefined()
  expect(answered("mail.test", [], RrType.MX)).toBeUndefined()
  // A name no relay grant can hold: an underscore label, or an all-numeric name.
  expect(answered("_srv.test", [a("_srv.test", "8.8.8.8")])).toBeUndefined()
  expect(answered("1.2.3.4", [a("1.2.3.4", "8.8.8.8")])).toBeUndefined()
})

test("a truncated answer gives no hints (RFC 2181 §9)", () => {
  const complete = responseWith(query("cut.test", RrType.A), [a("cut.test", "8.8.8.8")])
  expect(readAddressAnswers(complete)?.answers).toHaveLength(1)
  expect(readAddressAnswers(truncated(complete))).toBeUndefined()
})

test("a fresh zero-TTL answer expires that name's hint at once and allocates nothing", () => {
  const { hints, advance } = clocked()
  const record: NetworkEgress = {}
  hints.learn(record, "n.test", [{ address: "8.8.8.8", ttlSeconds: MINUTE }])
  hints.learn(record, "m.test", [{ address: "8.8.8.8", ttlSeconds: MINUTE }])
  advance(10 * SECOND_MS)
  hints.learn(record, "n.test", [{ address: "8.8.8.8", ttlSeconds: 0 }])
  expect(hints.names(record, "8.8.8.8")).toEqual(["m.test"])
  hints.learn(record, "m.test", [{ address: "8.8.8.8", ttlSeconds: 0 }])
  expect(hints.names(record, "8.8.8.8")).toBeUndefined()
  expect(hints.addressCount(record)).toBe(0)
  const fresh: NetworkEgress = {}
  hints.learn(fresh, "n.test", [{ address: "8.8.8.8", ttlSeconds: 0 }])
  expect(hints.addressCount(fresh)).toBe(0)
})

test("an address keeps its two most recent names, each until its own expiry", () => {
  const { hints, advance } = clocked()
  const record: NetworkEgress = {}
  hints.learn(record, "one.test", [{ address: "8.8.8.8", ttlSeconds: 10 }])
  hints.learn(record, "two.test", [{ address: "8.8.8.8", ttlSeconds: 30 }])
  expect(hints.names(record, "8.8.8.8")).toEqual(["two.test", "one.test"])
  hints.learn(record, "three.test", [{ address: "8.8.8.8", ttlSeconds: 30 }])
  expect(hints.names(record, "8.8.8.8")).toHaveLength(HINT_NAMES_PER_ADDRESS)
  expect(hints.names(record, "8.8.8.8")).toEqual(["three.test", "two.test"])
  // Reading never renews a name; at its expiry it is gone.
  advance(29 * SECOND_MS)
  expect(hints.names(record, "8.8.8.8")).toEqual(["three.test", "two.test"])
  advance(SECOND_MS)
  expect(hints.names(record, "8.8.8.8")).toBeUndefined()
  // A later answer sets the expiry from its own TTL; a TTL of zero adds nothing.
  hints.learn(record, "one.test", [{ address: "8.8.8.8", ttlSeconds: 5 }])
  hints.learn(record, "zero.test", [{ address: "8.8.8.8", ttlSeconds: 0 }])
  expect(hints.names(record, "8.8.8.8")).toEqual(["one.test"])
  hints.learn(record, "one.test", [{ address: "8.8.8.8", ttlSeconds: 1 }])
  advance(SECOND_MS)
  expect(hints.names(record, "8.8.8.8")).toBeUndefined()
  // A zero-TTL answer does not even take an address slot.
  const fresh: NetworkEgress = {}
  hints.learn(fresh, "zero.test", [{ address: "8.8.8.8", ttlSeconds: 0 }])
  expect(hints.addressCount(fresh)).toBe(0)
})

test("hints belong to one record, and a v4-mapped address finds its IPv4 hint", () => {
  const { hints } = clocked()
  const record: NetworkEgress = {}
  hints.learn(record, "www.test", [
    { address: "93.184.216.34", ttlSeconds: MINUTE },
    { address: "2001:4860::8888", ttlSeconds: MINUTE },
  ])
  expect(hints.names({}, "93.184.216.34")).toBeUndefined()
  expect(hints.names(undefined, "93.184.216.34")).toBeUndefined()
  expect(hints.names(record, "::ffff:93.184.216.34")).toEqual(["www.test"])
  expect(hints.names(record, "::FFFF:93.184.216.34")).toEqual(["www.test"])
  expect(hints.names(record, "2001:4860::8888")).toEqual(["www.test"])
  expect(hints.names(record, "::ffff:5db8:d822")).toBeUndefined()
})

test("a record keeps its 4096 most recently used addresses", () => {
  const { hints } = clocked()
  const record: NetworkEgress = {}
  const address = (index: number) =>
    `11.${(index >> 16) & 0xff}.${(index >> 8) & 0xff}.${index & 0xff}`
  for (let index = 0; index < HINT_ADDRESSES; index++)
    hints.learn(record, "n.test", [{ address: address(index), ttlSeconds: MINUTE }])
  expect(hints.addressCount(record)).toBe(HINT_ADDRESSES)
  // Reading the oldest makes it recent, so the next new address pushes out the second oldest.
  expect(hints.names(record, address(0))).toEqual(["n.test"])
  hints.learn(record, "n.test", [{ address: address(HINT_ADDRESSES), ttlSeconds: MINUTE }])
  expect(hints.addressCount(record)).toBe(HINT_ADDRESSES)
  expect(hints.names(record, address(0))).toEqual(["n.test"])
  expect(hints.names(record, address(1))).toBeUndefined()
  expect(hints.names(record, address(HINT_ADDRESSES))).toEqual(["n.test"])
})
