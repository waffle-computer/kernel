/** Files that every Linux has: the time zones, and a few in `/etc`. */
import { lines, type ScriptCase } from "../case.ts"

const NO_ZONES = "no time zones are there"
const NO_SERVICES = "/etc/services is missing"
const NO_NUMBER = "the computer has no number"
/** The new kernel's page puts `/etc/hosts` where it belongs. The tests in Bun have a kernel without that file. */
const ONLY_IN_A_PAGE = true

const cases: readonly ScriptCase[] = [
  {
    name: "the time zones are found through links and dots, and only with the right letters",
    script: "zones walking",
    out: lines(
      "through links: 1 1",
      "with dots: 1",
      "in small letters: 0 0",
      "stat zones/Asia/Nowhere: ENOENT",
      "stat zones/UTC/: ENOTDIR",
      "stat zones/UTC/x: ENOTDIR",
      "the parents are right: 1 1",
      "open Asia/Tokyo in dir O_RDONLY: ok",
      "open ../zoneinfo/UTC in dir O_RDONLY: ok",
    ),
    fails: { new: NO_ZONES },
  },
  {
    name: "a child has the folder and the open file of its parent among the time zones",
    script: "zones forked",
    out: lines(
      "the child: in /usr/share/zoneinfo/Asia, Tokyo is there: 1",
      "Z, UTC is there: 1",
      "ended with 0",
      "the parent: in /usr/share/zoneinfo/Asia, Tokyo is there: 1",
      "i",
    ),
    fails: { new: NO_ZONES },
  },
  {
    name: "a new program goes on in the same folder of the time zones, with the same file",
    script: "zones started",
    out: lines(
      "the new program: in /usr/share/zoneinfo/Asia, Tokyo is there: 1",
      "Zif",
      "ended with 0",
    ),
    fails: { new: NO_ZONES },
  },
  {
    name: "the list of the time zones has each name once",
    script: [
      "cd /usr/share/zoneinfo",
      "ls Asia | sort > /work/one; ls Asia | sort -u | cmp - /work/one && echo once",
      "ls Asia | grep -c -x -e Tokyo -e Jerusalem -e Kolkata",
      "ls -d Asia Europe America UTC",
      "for zone in Asia/*; do test -d $zone || test -s $zone || echo $zone is empty; done",
      "cmp Asia/Jerusalem Asia/Tel_Aviv && echo one zone with two names",
    ].join("\n"),
    out: lines("once", 3, "America", "Asia", "Europe", "UTC", "one zone with two names"),
    fails: { new: NO_ZONES },
  },
  {
    name: "programs tell the time of other places",
    script: "for zone in Asia/Tokyo America/New_York UTC; do TZ=$zone date -d @0 +%H:%M; done",
    out: lines("09:00", "19:00", "00:00"),
  },
  {
    name: "the zone of the computer is a link to one of the time zones",
    script: [
      "test -L /etc/localtime && echo a link",
      "for path in /etc/localtime /usr/../etc/./localtime; do head -c 4 $path; echo; done",
      "cd /etc && head -c 4 localtime; echo",
      "case $(cd -P /etc && ls -l localtime) in *'/usr/share/zoneinfo/'?*) echo to a zone; esac",
      "cat /etc/localtime/ 2>/dev/null || echo not a folder",
      "rm -f /etc/localtime 2>/dev/null || echo it stays",
      "test -L /etc/localtime && echo a link",
    ].join("\n"),
    out: lines("a link", "TZif", "TZif", "TZif", "to a zone", "not a folder", "it stays", "a link"),
    fails: { new: NO_ZONES },
  },
  {
    name: "links and dots lead to the files in /etc",
    script: "zones to-etc; grep -q '^127.0.0.1.*localhost' whole && echo it knows itself",
    out: lines(
      "10 of 10 lead there",
      "etc/hosts: ENOENT",
      "/etc/hosts/: ENOTDIR",
      "slash: ENOTDIR",
      "folder/Hosts: ENOENT",
      "/etc/hosts/x: ENOTDIR",
      "shut/link: EACCES",
      "it knows itself",
    ),
    threads: ONLY_IN_A_PAGE,
  },
  {
    name: "a file in /etc is opened once more by the name of its descriptor",
    script: [
      "exec 7< /etc/hosts",
      "head -c 5 <&7 > /dev/null",
      "cmp /dev/fd/7 /etc/hosts && echo from the beginning",
      "test /dev/fd/7 -ef /etc/hosts && echo the same file",
      "test -r /etc/hosts && ! test -w /etc/hosts && ! test -x /etc/hosts && echo only to read",
    ].join("\n"),
    out: lines("from the beginning", "the same file", "only to read"),
    threads: ONLY_IN_A_PAGE,
    fails: { new: "access asks for no modes but for running a file" },
  },
  {
    name: "programs find the computer itself and its name server",
    script: "cat /etc/hosts /etc/resolv.conf",
    out: lines(
      "127.0.0.1\tlocalhost",
      "::1\tlocalhost ip6-localhost ip6-loopback",
      "nameserver 127.0.0.1",
      "options timeout:5 attempts:2",
    ),
    threads: ONLY_IN_A_PAGE,
    // docs/vfs.md: both are the runtime's own.
    fails: { linux: "each Linux has its own" },
  },
  {
    name: "well-known services have their numbers",
    script: [
      "grep -cE '^(ssh[[:space:]]+22/tcp|domain[[:space:]]+53/(tcp|udp)|https[[:space:]]+443/tcp)' /etc/services",
      "test -w /etc/services || echo only to read",
    ].join("\n"),
    out: lines(4, "only to read"),
    fails: { new: NO_SERVICES },
  },
  {
    name: "/etc/hosts is for everybody to read and for nobody to change",
    script: "zones hosts-kept",
    out: lines(
      "open /etc/hosts O_RDONLY: ok",
      "open /etc/hosts O_WRONLY: EACCES",
      "open /etc/hosts O_WRONLY | O_CREAT | O_EXCL: EEXIST",
      "open /etc/hosts O_RDONLY | O_DIRECTORY: ENOTDIR",
      "everybody reads: 1, nobody writes: 1",
      "a real path: /etc/hosts",
    ),
    threads: ONLY_IN_A_PAGE,
  },
  {
    name: "/etc/services is for everybody to read and for nobody to change",
    script: "zones services-kept",
    out: lines(
      "open /etc/services O_RDONLY: ok",
      "open /etc/services O_WRONLY: EACCES",
      "open /etc/services O_WRONLY | O_CREAT | O_EXCL: EEXIST",
      "open /etc/services O_RDONLY | O_DIRECTORY: ENOTDIR",
      "everybody reads: 1, nobody writes: 1",
    ),
    fails: { new: NO_SERVICES },
  },
  {
    name: "the computer has a number of its own that stays",
    script: [
      "grep -c -x '[0-9a-f]\\{32\\}' /etc/machine-id",
      "wc -c < /etc/machine-id",
      "cat /etc/machine-id > one; sh -c 'cat /etc/machine-id' | cmp - one && echo the same",
      "cat /etc/machine-ID 2>/dev/null || echo not in capitals",
    ].join("\n"),
    out: lines(1, 33, "the same", "not in capitals"),
    fails: { new: NO_NUMBER },
  },
]
export default cases
