/** What programs know the other computer by. */

/** Reads as a public address, because a relay goes nowhere else. In the network of the test it is this machine's own. */
export const FAR_ADDRESS = "11.250.1.20"
export const FAR_NAMES = {
  server: "far.test",
  /** Its address is one of a private network, where a relay must not go. */
  private: "private.test",
  /** Its answer comes too late. */
  slow: "slow.test",
  /** Its answer doesn't fit into a datagram. */
  many: "many.test",
} as const
export const LISTED_ADDRESSES = 60
export enum FarPort {
  Web = 8000,
  Echo = 8001,
}
