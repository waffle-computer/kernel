import { ErrorConstructor } from "../../proc/intrinsics.js"
import {
  createAbsentMediaGuest,
  createMediaGuest,
  type MediaGuest,
  type MediaSignalHooks,
} from "./guest.js"
import type { MediaConnection } from "./protocol.js"

/** Loaded only for an image that imports this service or has a grant. */
export function prepareMedia(
  connection: MediaConnection | undefined,
  memory: () => WebAssembly.Memory | undefined,
  live: () => void,
  hooks?: MediaSignalHooks,
): MediaGuest {
  live()
  const bound = () => {
    const value = memory()
    if (!value) throw new ErrorConstructor("Media memory is not bound")
    return value
  }
  if (!connection) return createAbsentMediaGuest(bound, live)
  return createMediaGuest(connection, bound, live, hooks)
}
