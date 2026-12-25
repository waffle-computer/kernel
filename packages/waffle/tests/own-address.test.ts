import { expect, test } from "bun:test"
import { inetAton, inetNtop, inetPton6 } from "../browser/net/lookup/inet-text.js"
import { isOwnAddress, isWildcard, unmapped } from "../browser/net/own-address.js"

const host = (text: string): Uint8Array => (text.includes(":") ? inetPton6 : inetAton)(text)!
const WILDCARDS = ["0.0.0.0", "::", "::ffff:0.0.0.0"]
const OWN = ["127.0.0.1", "127.255.255.254", "::1", "::ffff:127.0.0.1", "::ffff:127.9.9.9"]
/** The closest ones that belong to somebody else, or to nobody. */
const OTHERS = [
  "0.0.0.1",
  "126.255.255.255",
  "128.0.0.1",
  "::2",
  "1::1",
  "::127.0.0.1",
  "::fffe:127.0.0.1",
  "1::ffff:127.0.0.1",
  "::ffff:0.0.0.1",
  "::ffff:128.0.0.1",
  "::ffff:192.0.2.1",
]

test("an address is the same one in its form for IPv6", () => {
  const plain = ["::ffff:192.0.2.1", "192.0.2.1", "2001:db8::1", "::192.0.2.1"].map((text) =>
    inetNtop(unmapped(host(text))),
  )
  expect(plain).toEqual(["192.0.2.1", "192.0.2.1", "2001:db8::1", "::c000:201"])
})
test("this computer has its loopback addresses and the wildcards, in every form", () => {
  const all = WILDCARDS.concat(OWN, OTHERS)
  expect(all.filter((text) => isWildcard(host(text)))).toEqual(WILDCARDS)
  expect(all.filter((text) => isOwnAddress(host(text)))).toEqual(WILDCARDS.concat(OWN))
})
