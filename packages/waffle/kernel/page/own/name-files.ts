/**
 * The files in which the C library looks names up: `/etc/hosts`, `/etc/resolv.conf` and `/etc/services`. Without the first one
 * programs would ask the name server for `localhost`.
 */
import { OpenFlag, ROOT_INO } from "../../tables/files.ts"
import type { AsRoot } from "./as-root.ts"

const FOLDER = "/etc"
/** Gets its real name when it is whole. So a page that ends in the middle leaves no half of one that then stays for good. */
const UNFINISHED = `${FOLDER}/.unfinished-names`
const MODE = 0o644

const HOSTS = ["127.0.0.1\tlocalhost", "::1\tlocalhost ip6-localhost ip6-loopback"]
/** The kernel answers there itself. The options are those that musl has without any. */
const RESOLVER = ["nameserver 127.0.0.1", "options timeout:5 attempts:2"]
/**
 * Common ones from https://www.iana.org/assignments/service-names-port-numbers, each with the protocols that the list has for
 * it. No system's own file was copied.
 */
const BOTH =
  "echo 7 discard 9 daytime 13 ftp-data 20 ftp 21 ssh 22 telnet 23 smtp 25 time 37 domain 53 bootps 67 bootpc 68 tftp 69 " +
  "finger 79 http 80 kerberos 88 pop3 110 sunrpc 111 nntp 119 ntp 123 snmp 161 snmptrap 162 irc 194 ldap 389 https 443 " +
  "submission 587 ldaps 636 rsync 873 pop3s 995 mysql 3306 postgresql 5432 http-alt 8080"
const ONLY_TCP = "imap 143 submissions 465 imaps 993"
const ONLY_UDP = "syslog 514"

const linesFor = (services: string, protocol: string): string[] =>
  Array.from(services.matchAll(/(\S+) (\d+)/g), ([, name, port]) => `${name}\t${port}/${protocol}`)
const servicesLines = (): string[] =>
  linesFor(`${BOTH} ${ONLY_TCP}`, "tcp").concat(linesFor(`${BOTH} ${ONLY_UDP}`, "udp"))

const FILES: Readonly<Record<string, () => readonly string[]>> = {
  [`${FOLDER}/hosts`]: () => HOSTS,
  [`${FOLDER}/resolv.conf`]: () => RESOLVER,
  [`${FOLDER}/services`]: servicesLines,
}

/** Before the first program. What is there already stays as it is, also a link that leads nowhere. */
export async function addNameFiles(root: AsRoot): Promise<void> {
  const { files } = root
  const { inRust } = files
  if (inRust) {
    const all = Object.entries(FILES).map(([path, lines]) => ({
      path,
      bytes: bytesOf(lines()),
      mode: MODE,
    }))
    return root.made(inRust.system.texts(files, all))
  }
  await root.act(FOLDER, () => files.makeDirs(FOLDER))
  for (const [path, lines] of Object.entries(FILES))
    if (!(await root.statOf(path))) await add(root, path, bytesOf(lines()))
}
const bytesOf = (lines: readonly string[]): Uint8Array =>
  new TextEncoder().encode(`${lines.join("\n")}\n`)
async function add(root: AsRoot, path: string, bytes: Uint8Array): Promise<void> {
  const files = root.comparison
  const flags = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.TRUNC
  const open = (): number => files.open(ROOT_INO, UNFINISHED, flags, MODE)
  await root.using(path, open, (handle) => root.act(path, () => files.write(handle, bytes, 0)))
  await root.act(path, () => files.rename(ROOT_INO, UNFINISHED, ROOT_INO, path))
}
