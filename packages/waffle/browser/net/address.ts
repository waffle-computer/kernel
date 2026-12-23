import { IpFamily } from "./net-constants.js"
import type { PeerAddr } from "./protocol.js"

export function isPeerAddr(value: unknown): value is PeerAddr {
  if (!value || typeof value !== "object") return false
  if (!("address" in value) || !("port" in value) || !("family" in value)) return false
  const port = value.port
  return (
    typeof value.address === "string" &&
    typeof port === "number" &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535 &&
    (value.family === IpFamily.V4 || value.family === IpFamily.V6)
  )
}
