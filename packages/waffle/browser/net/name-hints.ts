// The kernel's address → name hints, one set per egress record (ADR 008 "Hint set"). The DNS
// forwarder writes them from live answers; a TCP connect and an external datagram read them and
// hand the names to the record's `connect` or `datagram` with the numeric target. Hints are
// candidates only: the relay resolves each name again and admits the address only if it is still
// in the answer. docs/host-abi.md "Outbound egress" is the contract.
import type { NetworkEgress } from "./outbound.js"

/** Names one address keeps, the most recent first. The relay accepts at most this many. */
export const HINT_NAMES_PER_ADDRESS = 2
/** Addresses one egress record keeps; the least recently used goes first. */
export const HINT_ADDRESSES = 4096
/**
 * A name stays for at least so long, also when its answer lives shorter or not at all: a program connects after it has
 * looked up, and some keep the address for a minute. Linux never asks for the lifetime in `connect`.
 */
export const LEAST_HINT_SECONDS = 120
const MS_PER_SECOND = 1000
const MAPPED_V4_PREFIX = "::ffff:"

/** One A or AAAA answer for a name: the address and its TTL along the whole CNAME path. */
export interface AddressAnswer {
  readonly address: string
  readonly ttlSeconds: number
}

/**
 * The key for `address`. A v4-mapped IPv6 address names the IPv4 address it maps, as the relay's
 * canonical form does, so a dual-stack socket's mapped connect finds the A answer's hint.
 */
function hintKey(address: string): string {
  const lower = address.toLowerCase()
  const mapped = lower.startsWith(MAPPED_V4_PREFIX) ? lower.slice(MAPPED_V4_PREFIX.length) : ""
  return mapped.includes(".") ? mapped : lower
}

/** When a name ends, in milliseconds of the clock. */
interface Life {
  /** The DNS lifetime of its answer is over. */
  readonly valid: number
  /** It is no hint any more. Never before `valid`. */
  readonly kept: number
}

function lifeOf(ttlSeconds: number, now: number): Life {
  const kept = Math.max(ttlSeconds, LEAST_HINT_SECONDS)
  return { valid: now + ttlSeconds * MS_PER_SECOND, kept: now + kept * MS_PER_SECOND }
}

/** Drops the names that are kept no longer. */
function prune(names: Map<string, Life>, now: number): void {
  for (const [name, { kept }] of names) if (kept <= now) names.delete(name)
}

/** Which name makes room for `newest`: one whose answer is no longer valid, else the oldest. */
function leastUseful(names: Map<string, Life>, newest: string, now: number): string {
  const others = Array.from(names).filter(([name]) => name !== newest)
  const [name] = others.find(([, { valid }]) => valid <= now) ?? others[0]!
  return name
}

/**
 * One record's hints. Each address maps its names to their ends. Map order is recency: a name
 * moves to the end when an answer names it, and an address when it is written or read.
 */
class HintSet {
  readonly #addresses = new Map<string, Map<string, Life>>()

  learn(name: string, address: string, life: Life, now: number): void {
    const key = hintKey(address)
    const names = this.#addresses.get(key) ?? new Map<string, Life>()
    this.#addresses.delete(key)
    this.#addresses.set(key, names)
    names.delete(name)
    names.set(name, life)
    prune(names, now)
    if (names.size > HINT_NAMES_PER_ADDRESS) names.delete(leastUseful(names, name, now))
    for (const oldest of this.#addresses.keys()) {
      if (this.#addresses.size <= HINT_ADDRESSES) break
      this.#addresses.delete(oldest)
    }
  }

  names(address: string, now: number): readonly string[] | undefined {
    const key = hintKey(address)
    const names = this.#addresses.get(key)
    if (!names) return undefined
    this.#addresses.delete(key)
    prune(names, now)
    if (names.size === 0) return undefined
    this.#addresses.set(key, names)
    const recent = Array.from(names.keys())
    recent.reverse()
    return Object.freeze(recent)
  }

  get size(): number {
    return this.#addresses.size
  }
}

/**
 * The hint sets of every egress record in one runtime, held only as long as the record is.
 * `now` is a monotonic millisecond clock.
 */
export class NameHints {
  readonly #records = new WeakMap<NetworkEgress, HintSet>()

  constructor(private readonly now: () => number = () => performance.now()) {}

  /**
   * `egress` received `answers` for `name`. It stays for `ttlSeconds` after now, and for
   * `LEAST_HINT_SECONDS` if that is longer. A later answer sets its end again from that answer's
   * TTL, and reading a hint never renews it.
   */
  learn(egress: NetworkEgress, name: string, answers: readonly AddressAnswer[]): void {
    if (answers.length === 0) return
    const now = this.now()
    const set = this.#records.get(egress) ?? new HintSet()
    this.#records.set(egress, set)
    for (const { address, ttlSeconds } of answers)
      set.learn(name, address, lifeOf(ttlSeconds, now), now)
  }

  /** The names `egress` keeps for `address`, the most recent first, or undefined. */
  names(egress: NetworkEgress | undefined, address: string): readonly string[] | undefined {
    if (!egress) return undefined
    return this.#records.get(egress)?.names(address, this.now())
  }

  /** Addresses `egress` holds hints for, expired or not, for bound checks. */
  addressCount(egress: NetworkEgress): number {
    return this.#records.get(egress)?.size ?? 0
  }
}
