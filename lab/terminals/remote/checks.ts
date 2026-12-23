/** Scripts for `bash` in a browser, and what they print. */
import { PYTHON_PATH } from "../../programs/python.ts"
import { FAR_ADDRESS, FAR_NAMES, FarPort } from "./names.ts"

export interface Check {
  readonly name: string
  readonly script: string
  readonly wanted: string | RegExp
  /** It has no way to other computers. */
  readonly isAlone?: boolean
}
const { server, slow, many, private: hidden } = FAR_NAMES
export const WEB = `http://${server}:${FarPort.Web}`
export const FILE_BYTES = 5_000_000
/** The C library takes no more of a longer answer. */
const MOST_ADDRESSES = 48
const RIGHT = "names: right"
const PYTHON = `import hashlib, urllib.request as web
got = web.urlopen("${WEB}/bytes/${FILE_BYTES}").read()
sent = b"x" * 1000000
print(hashlib.sha256(got).hexdigest(), web.urlopen(web.Request("${WEB}/echo", data=sent)).read() == sent)`
const PERSON = "GIT_AUTHOR_NAME=b GIT_AUTHOR_EMAIL=b@b GIT_COMMITTER_NAME=b GIT_COMMITTER_EMAIL=b@b"
/** What a copy of a repository is made of. */
export const STATE = "git log --oneline | wc -l; git rev-parse HEAD HEAD^{tree} v1 origin/side; git ls-files -s | sha256sum; git ls-files | git hash-object --stdin-paths | sha256sum"

/** `sum` is the checksum of the file on the other computer, `state` what native git says about the repository. */
export const checks = (sum: string, state: string): readonly Check[] => [
  { name: "a name has its address", script: `names find ${server}`, wanted: `${server}: 1, the last is ${FAR_ADDRESS}\n${RIGHT}` },
  { name: "localhost needs nobody", script: "names find localhost", wanted: `localhost: 2, the last is 127.0.0.1\n${RIGHT}`, isAlone: true },
  { name: "a name that nobody has", script: "names find none.test", wanted: `none.test: Name does not resolve\n${RIGHT}` },
  { name: "an answer that doesn't fit into a datagram", script: `names find ${many}`, wanted: new RegExp(`^${many}: ${MOST_ADDRESSES}, the last is 11\\.250\\.2\\.\\d+\\n${RIGHT}$`) },
  { name: "a connection by name", script: `names reach ${server} ${FarPort.Echo}`, wanted: `${server}: 1, the last is ${FAR_ADDRESS}\n${RIGHT}` },
  // The relay leaves such addresses out of its answers.
  { name: "a private address", script: `curl -sS http://${hidden}:${FarPort.Web}/bytes/1; echo $?`, wanted: `curl: (6) Could not resolve host: ${hidden}\n6` },
  { name: "no name without a way", script: `names find ${server}`, wanted: `${server}: Try again\n${RIGHT}`, isAlone: true },
  { name: "an answer that comes too late", script: `names find ${slow}`, wanted: `${slow}: Try again\n${RIGHT}` },
  { name: "the time for a name", script: `names time ${server}`, wanted: new RegExp(`^\\d+\\.\\d\\d ms each\\n${RIGHT}$`) },
  { name: "bash alone", script: `exec 3<>/dev/tcp/${server}/${FarPort.Echo}; echo over there >&3; read -r line <&3; echo "$line"`, wanted: "over there" },
  { name: "curl gets a file", script: `curl -sS ${WEB}/bytes/${FILE_BYTES} | sha256sum`, wanted: `${sum}  -` },
  { name: "curl sends one", script: `curl -sS ${WEB}/bytes/3000000 -o /tmp/sent && curl -sS --data-binary @/tmp/sent ${WEB}/echo | sha256sum && sha256sum < /tmp/sent`, wanted: /^(\w{64} {2}-)\n\1$/ },
  {
    name: "curl follows, and says what is wrong",
    script: `curl -sSL -o /dev/null -w '%{http_code} %{num_redirects} %{size_download}\\n' ${WEB}/moved; curl -sS -f ${WEB}/nothing; echo $?; curl -sS http://none.test/; echo $?`,
    wanted: /^200 1 10\ncurl: \(22\).*404\n22\ncurl: \(6\) Could not resolve host: none\.test\n6$/,
  },
  { name: "python reads and sends", script: `PYTHONPATH=${PYTHON_PATH} python -c '${PYTHON}' 2> /tmp/warnings`, wanted: `${sum} True` },
  { name: "git takes a copy", script: `cd /work && git clone -q ${WEB}/small.git 2> /tmp/warnings && cd small && git fsck --strict --no-progress && git status --short && { ${STATE}; }`, wanted: state },
  {
    name: "git changes it and sends it back",
    script: `cd /work/small && export ${PERSON} && echo new > src/new && git add src/new && git commit -qm four && git push -q origin main && git fetch -q && git -c color.ui=never status -sb`,
    wanted: "## main...origin/main",
  },
]
