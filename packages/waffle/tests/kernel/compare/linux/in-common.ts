/**
 * What a written answer and one of real Linux can both say, part by part. Each side has things that the other one hasn't: Linux tells
 * nobody what is in its tables of pipes and terminals, and has no Workers.
 */
const FILE = [
  "mode",
  "owner",
  "names",
  "entries",
  "size",
  "holds",
  "to",
  "read",
  "written",
  "changed",
].concat("directory", "file", "link", "FIFO", "device")
const DESCRIPTOR = [
  "file",
  "pipe",
  "terminal",
  "the other side of terminal",
  "same as",
  "at",
  "for",
].concat("appends", "never waits", "closes at exec")
const PROCESS = ["state", "group", "session", "umask", "works in"].concat(
  "blocked",
  "ignored",
  "caught",
  "pending",
  "shared",
)
/** The other ways to run a case, and where it can be stopped. Linux has only the first way. */
const OTHERS = /^(with threads:|with a disk:|may stop with: |or also: )/
const CHANGE =
  /^(\/.*?|(?:root|owner|group|stranger|child \d+)(?: fd \d+)?)(: | is new: | is gone$)(.*)$/
/** Its bytes are not in the tables. */
const OF_IMAGE = "/bin/tool"
/** From the real system. */
const LEFT_OUT = /^\/dev(\/|$)/
/** A call that waits is told by nobody else. */
const CALL = /^\w+ → |^answers /
const LISTS = /^(fd_readdir → \w+).*$/
/** What a call wrote before the program left, and the row of a process. */
const [WHEN_LEFT, ROW] = [/^(\w+ → left).*$/, /\b\d+ (?=with number \d+)/]
const ONLY_HERE = /, (dev|says|blocks|device) \d+/g
/** How long a directory is says how it is kept. And the devices come from the real system. */
const [DIRECTORY_SIZE, OF_DEVICE] = [/(type 3, names \d+), size \d+/, /(, of \/dev\/\w+).*$/]
const ENDS = "state runs → over with"

/** Splits at each comma that is not in a text or in brackets. */
function partsOf(text: string): string[] {
  const parts: string[] = []
  let [part, isText, depth] = ["", false, 0]
  for (const letter of text) {
    if (letter === '"' && !part.endsWith("\\")) isText = !isText
    // A long text has no end.
    if (letter === "…") isText = false
    if (!isText && letter === "(") depth++
    if (!isText && letter === ")") depth--
    if (letter === "," && !isText && depth === 0) {
      parts.push(part.trim())
      part = ""
    } else part += letter
  }
  return parts.concat(part.trim())
}
/** Linux drops these at once when nobody has asked for them, and Waffle when the program looks. */
const QUIET = /(?<=^(?:shared|pending) .*) ?\b(CHLD|URG|WINCH|CONT)\b/g
const NOTHING_NEW = /^(shared|pending)( none)? →( none)?$/
const asOnBoth = (part: string): string =>
  part
    .replaceAll(/(pipe|terminal) \d+/g, "$1")
    .replaceAll(/one without a name \(.*?\}\)/g, "one without a name")
    .replaceAll("is killed by", "over with signal")
    .replaceAll(QUIET, "")
function knownParts(subject: string): readonly string[] {
  if (subject.startsWith("/")) return FILE
  return / fd \d+$/.test(subject) ? DESCRIPTOR : PROCESS
}
function isKnown(part: string, known: readonly string[]): boolean {
  const name = part.replace(/^(now|no longer) /, "")
  return known.some((one) => name === one || name.startsWith(`${one} `))
}
function changeIn(line: string): string[] {
  const [, subject, how, text] = CHANGE.exec(line) ?? []
  if (subject === undefined || LEFT_OUT.test(subject)) return []
  if (text === "") return [line]
  const known = knownParts(subject)
  const parts = partsOf(text!)
    .filter((part) => isKnown(part, known) && !(subject === OF_IMAGE && part.startsWith("holds ")))
    .map(asOnBoth)
    .filter((part) => !NOTHING_NEW.test(part))
  // All else goes sooner or later, when somebody is over.
  const end = parts.find((part) => part.startsWith(ENDS))
  return (end ? [end] : parts).map((part) => `${subject}${how}${part}`)
}
const callOnBoth = (line: string): string =>
  line
    .replace(LISTS, "$1")
    .replace(OF_DEVICE, "$1")
    .replace(WHEN_LEFT, "$1")
    .replace(ROW, "")
    .replaceAll(ONLY_HERE, "")
    .replace(DIRECTORY_SIZE, "$1")
/** Each line is one part of an answer. */
export function inCommon(lines: readonly string[]): string[] {
  const end = lines.findIndex((line) => OTHERS.test(line))
  const own = end < 0 ? lines : lines.slice(0, end)
  const parts = own.flatMap((line) => {
    if (CALL.test(line)) return [callOnBoth(line)]
    return changeIn(line)
  })
  const over = parts.filter((part) => part.includes(`: ${ENDS}`)).map((part) => part.split(":")[0]!)
  return parts.filter((part) => !over.some((name) => part.startsWith(`${name} fd `)))
}
/** What only one of them says. */
export function unlike(written: readonly string[], onLinux: readonly string[]): string[] {
  const [here, there] = [inCommon(written), inCommon(onLinux)]
  return here
    .filter((part) => !there.includes(part))
    .map((part) => `here:  ${part}`)
    .concat(there.filter((part) => !here.includes(part)).map((part) => `Linux: ${part}`))
}
