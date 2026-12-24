/**
 * Paths as the page has them and as the store has them. The store's have one character for each byte. The page's are Unicode,
 * and a byte that is no UTF-8 stands there as U+DC80 to U+DCFF, so that every name can be told and given back.
 */
import { decodePathBytes, encodePathBytes, isCanonicalPath } from "../../../../core/path-bytes.ts"
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"

const ASCII = /^[\0-\x7f]*$/
/** `String.fromCharCode` takes them as arguments, and a path has no more. */
const LONGEST = 4096

/** From the root on, whether it says so or not. Nothing in it is worked out here: the kernel knows where `..` leads. */
export const absolute = (path: string): string => (path.startsWith("/") ? path : `/${path}`)

export function toStore(path: string): string {
  const whole = absolute(path)
  if (ASCII.test(whole)) return whole
  if (!isCanonicalPath(whole))
    throw new VfsErrnoError(Errno.EINVAL, "Pathname is not a canonical byte-path string")
  const bytes = encodePathBytes(whole)
  if (bytes.length > LONGEST)
    throw new VfsErrnoError(Errno.ENAMETOOLONG, "Pathname exceeds PATH_MAX")
  return String.fromCharCode(...bytes)
}
export function fromStore(name: string): string {
  if (ASCII.test(name)) return name
  return decodePathBytes(Uint8Array.from(name, (char) => char.charCodeAt(0)))
}

/** What is left without the slashes at its end. */
export const bare = (name: string): string => name.replace(/\/+$/, "") || "/"
/** The path of the directory that the last name is in. */
export function above(name: string): string {
  const path = bare(name)
  return bare(path.slice(0, path.lastIndexOf("/") + 1))
}
/** The path without `.`, `..` and slashes that say nothing. Without links on the way it leads to the same place. */
export function straight(name: string): string {
  const parts: string[] = []
  for (const part of name.split("/")) {
    if (part === "..") parts.pop()
    else if (part !== "" && part !== ".") parts.push(part)
  }
  return `/${parts.join("/")}`
}
export const lastOf = (name: string): string => {
  const path = bare(name)
  return path.slice(path.lastIndexOf("/") + 1)
}
export const within = (directory: string, name: string): string =>
  directory === "/" ? `/${name}` : `${directory}/${name}`
