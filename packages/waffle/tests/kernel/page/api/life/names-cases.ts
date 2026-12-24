/** What programs find in `/etc` and among the time zones on a volume that somebody has used before. */
import type { PageCase } from "../case.ts"
import { sh } from "./in-page.ts"
import { inVolume, withRuntime } from "./tools.ts"

const NAMES = "/usr/bin/names"
const TOKYO = "/usr/share/zoneinfo/Asia/Tokyo"
/** Runs each script in a runtime of its own, one after the other on the same volume. */
async function oneByOne(volume: string, scripts: readonly string[]): Promise<string[]> {
  const said: string[] = []
  const options = { ...inVolume(volume), timezone: "Asia/Tokyo" }
  for (const script of scripts)
    said.push(await withRuntime(options, (runtime) => sh(runtime, script)))
  return said
}
const scripts = (
  volume: string,
  name: string,
  steps: readonly (readonly [string, string])[],
): PageCase => ({
  name,
  right: steps.map(([, right]) => right),
  async got({ runtime }) {
    await runtime.dispose()
    return oneByOne(
      volume,
      steps.map(([script]) => script),
    )
  },
})
const LOOK = "head -n 1 /etc/hosts; head -c 4 /etc/localtime; echo"
const USUAL = "127.0.0.1\tlocalhost\nTZif\n"

export const nameCases: readonly PageCase[] = [
  scripts(
    "names-own",
    "a file of the volume goes before the page's, which comes back once that is gone",
    [
      ["rm /etc/hosts /etc/localtime; echo mine >/etc/hosts; echo here >/etc/localtime", ""],
      [`${LOOK}; rm /etc/hosts /etc/localtime`, "mine\nhere\n"],
      [LOOK, USUAL],
    ],
  ),
  scripts(
    "names-moved",
    "an /etc that was moved, is missing or is a link has the page's files after the next start",
    [
      ["mv /etc /etc.old", ""],
      [`${LOOK}; mv /etc /tmp/real; ln -s /tmp/real /etc`, USUAL],
      [LOOK, USUAL],
    ],
  ),
  scripts("names-far", "links that are longer than one path together lead to the files in /etc", [
    [
      'far=/tmp/; while test ${#far} -lt 3000; do far=$far./; done; ln -s /etc /tmp/a; ln -s "${far}a" /tmp/b; ' +
        'ln -s "${far}b" /tmp/c; head -n 1 /tmp/c/hosts; head -c 4 /tmp/c/localtime',
      "127.0.0.1\tlocalhost\nTZif",
    ],
  ]),
  scripts(
    "names-open",
    "a new program has the open zone of the computer, and what was read of it",
    [["exec 7</etc/localtime; head -c 1 <&7 >/dev/null; sh -c 'head -c 3 <&7'", "Zif"]],
  ),
  scripts("names-watched", "nobody who watches the time zones hears that others read them", [
    [`${NAMES} watching`, "watched: 1 1\nread: 1 1\nheard: -1\nended: 0 0\n"],
  ]),
  scripts(
    "names-path",
    "a descriptor for the path of the computer's zone says what it is, and reads nothing",
    [
      [
        `test -s ${TOKYO}; ${NAMES} path`,
        "the zone: 1\na link: 1\nstatfs: 0 0 0\nread: -1 Bad file descriptor\nagain: 1\nas a folder: -1 Not a directory\n",
      ],
    ],
  ),
]
