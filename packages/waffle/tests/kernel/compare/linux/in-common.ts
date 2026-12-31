/**
 * What a written answer and one of real Linux can both say, part by part. Each side has things that the other one hasn't: Linux tells
 * nobody what is in its tables of pipes and terminals, and has no Workers. What isn't compared has its reason here, and a part that
 * is neither compared nor listed is a difference. The written answer itself keeps all of it, and the core has to do exactly that.
 */
import { entryOnBoth, isCutOff } from "../look/entries.ts"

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
type Reasons = Readonly<Record<string, string>>
const [PLACES, NUMBERS] = [
  "each system gives places of its own",
  "each system gives numbers of its own",
]
const OF_THE_PARENT = "Linux tells only the parent, and the cases with `waitid` ask it"
const NOT_COMPARED: Readonly<Record<"file" | "descriptor" | "process", Reasons>> = {
  file: {
    place: PLACES,
    "next place": PLACES,
    "a new number": NUMBERS,
    number: "the devices come from the real system",
    volume: NUMBERS,
    "contents changed": "only Waffle has a time for that alone",
    "its bytes are elsewhere": "only Waffle has files of an image",
    "as the image has it": "only Waffle has files of an image",
  },
  descriptor: {
    "opened as": "Linux tells where the file is now",
    device: "the devices come from the real system",
    program: "only Waffle has files of an image",
  },
  process: {
    stopped: OF_THE_PARENT,
    stops: OF_THE_PARENT,
    news: OF_THE_PARENT,
    "last child": OF_THE_PARENT,
    terminal: "a case that asks for it shows it in its answer",
    "has begun on a terminal": "only Waffle notes that",
    meanwhile:
      "it is for a child that is not made yet, and Linux keeps that where nobody can read it",
  },
}
/** Whole lines, by what they begin with. */
const LINES_NOT_COMPARED: Reasons = {
  wakes: "Linux tells nobody whom it wakes",
  terminal: "Linux has no table of them that somebody can read",
  pipe: "Linux has no table of them that somebody can read",
  process: "it has no name in the case, and Linux gives it another number",
  volume: "Linux counts pages in its own way",
  "the system": "these are the tables of Waffle",
  "the blocks": "these are the tables of Waffle",
  "changes nothing": "then there is nothing to compare",
}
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
/** Behind the entries is how many bytes they need. */
const LISTS = /^(fd_readdir → 0), (?:(.*), )?(\d+)( \(\d+ times\))?$/
/** What a call wrote before the program left, and the row of a process. */
const [WHEN_LEFT, ROW] = [/^(\w+ → left).*$/, /\b\d+ (?=with number \d+)/]
const ONLY_HERE = /, (dev|says|blocks|device) \d+/g
/** How long a directory is says how it is kept. And the devices come from the real system. */
const [DIRECTORY_SIZE, OF_DEVICE] = [/(type 3, names \d+), size \d+/, /(, of \/dev\/\w+).*$/]
const ENDS = "state runs → over with"

/** Splits at each comma that is not in a text or in brackets. */
export function partsOf(text: string): string[] {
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
/** On Linux time goes on by itself. */
const ONE_LATER = / \+ \d+ ns\b/g
/** Linux drops these at once when nobody has asked for them, and Waffle when the program looks. */
const QUIET = /(?<=^(?:shared|pending) .*) ?\b(CHLD|URG|WINCH|CONT)\b/g
const NOTHING_NEW = /^(shared|pending)( none)? →( none)?$/
const asOnBoth = (part: string): string =>
  part
    .replaceAll(/(pipe|terminal) \d+/g, "$1")
    .replaceAll(/one without a name \(.*?\}\)/g, "one without a name")
    .replaceAll("is killed by", "over with signal")
    .replaceAll(ONE_LATER, "")
    .replaceAll(QUIET, "")
interface Parts {
  readonly compared: readonly string[]
  readonly others: Reasons
}
function partsFor(subject: string): Parts {
  if (subject.startsWith("/")) return { compared: FILE, others: NOT_COMPARED.file }
  return / fd \d+$/.test(subject)
    ? { compared: DESCRIPTOR, others: NOT_COMPARED.descriptor }
    : { compared: PROCESS, others: NOT_COMPARED.process }
}
const isOneOf = (text: string, names: readonly string[]): boolean =>
  names.some((name) => text === name || text.startsWith(`${name} `) || text.startsWith(`${name}:`))
const isPart = (part: string, names: readonly string[]): boolean =>
  isOneOf(part.replace(/^(now|no longer) /, ""), names)
const UNKNOWN = "nobody says whether Linux has this: "
function changeIn(line: string): string[] {
  const [, subject, how, text] = CHANGE.exec(line) ?? []
  if (subject === undefined)
    return isOneOf(line, Object.keys(LINES_NOT_COMPARED)) ? [] : [UNKNOWN + line]
  if (LEFT_OUT.test(subject)) return []
  if (text === "") return [line]
  const { compared, others } = partsFor(subject)
  const unknown = partsOf(text!)
    .filter((part) => !isPart(part, compared) && !isPart(part, Object.keys(others)))
    .map((part) => UNKNOWN + part)
  const parts = partsOf(text!)
    .filter(
      (part) => isPart(part, compared) && !(subject === OF_IMAGE && part.startsWith("holds ")),
    )
    .concat(unknown)
    .map(asOnBoth)
    .filter((part) => !NOTHING_NEW.test(part))
  // All else goes sooner or later, when somebody is over.
  const end = parts.find((part) => part.startsWith(ENDS))
  return (end ? [end] : parts).map((part) => `${subject}${how}${part}`)
}
/** Each system has the names in an order of its own. One that was cut off stays the last one. */
function listOnBoth(_line: string, answer: string, list = "", bytes: string, times = ""): string {
  const entries = partsOf(list).filter((entry) => entry !== "")
  const whole = entries.filter((entry) => !isCutOff(entry)).map(entryOnBoth)
  const all = whole.toSorted().concat(entries.filter(isCutOff).map(entryOnBoth))
  return `${answer}, ${bytes} bytes: ${all.join(", ")}${times}`
}
/** The number of a file without a name, which each system gives as it likes. */
const NUMBER = /\bfile \d+(?= without a name)/g
const callOnBoth = (line: string): string =>
  line
    .replace(LISTS, listOnBoth)
    .replaceAll(NUMBER, "file")
    .replaceAll(ONE_LATER, "")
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
const REPEATED = / \((\d+) times\)$/
/** Each call by itself, in the order in which they were made. */
function callsOf(parts: readonly string[]): readonly string[] {
  return parts
    .filter((part) => CALL.test(part))
    .flatMap((part) => {
      const count = Number(REPEATED.exec(part)?.[1] ?? 1)
      return Array.from({ length: count }, () => part.replace(REPEATED, ""))
    })
}
/** What only one of them says, or neither. Of two calls that stand in the same place, both are here when they aren't the same. */
export interface Unlike {
  readonly calls: readonly (readonly [here: string | undefined, onLinux: string | undefined])[]
  readonly here: readonly string[]
  readonly onLinux: readonly string[]
}
export function unlike(written: readonly string[], onLinux: readonly string[]): Unlike {
  const [here, there] = [inCommon(written), inCommon(onLinux)]
  const [own, others] = [callsOf(here), callsOf(there)]
  const count = Math.max(own.length, others.length)
  const isChange = (part: string): boolean => !CALL.test(part)
  return {
    calls: Array.from({ length: count }, (_, i) => [own[i], others[i]] as const).filter(
      ([one, other]) => one !== other,
    ),
    here: here.filter((part) => isChange(part) && !there.includes(part)),
    onLinux: there.filter((part) => isChange(part) && !here.includes(part)),
  }
}
