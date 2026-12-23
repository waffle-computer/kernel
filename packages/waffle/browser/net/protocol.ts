// Values and records the page's sockets share with their callers.
import type { IpFamily } from "./net-constants.js"

/** A write or read that would block. */
export const AGAIN = -2

/** Largest chunk handed on at once; bigger ones are split. */
export const MAX_RECORD = 64 * 1024

export interface PeerAddr {
  address: string
  port: number
  family: IpFamily
}

export interface NetError {
  name: string
  message: string
  code?: string
  syscall?: string
  hostname?: string
  address?: string
  port?: number
}
