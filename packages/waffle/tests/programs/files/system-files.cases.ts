/** Files that every Linux has: the time zones, and a few in `/etc`. */
import { lines, type ScriptCase, Shell } from "../case.ts"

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
  },
  {
    name: "a new program goes on in the same folder of the time zones, with the same file",
    script: "zones started",
    out: lines(
      "the new program: in /usr/share/zoneinfo/Asia, Tokyo is there: 1",
      "Zif",
      "ended with 0",
    ),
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
      "case $(readlink -f /etc/localtime) in /usr/share/zoneinfo/?*) echo to a zone; esac",
      "head -c 4 /etc/localtime; echo",
      "cd /etc && head -c 4 localtime; echo",
      "head -c 4 /usr/../etc/./localtime; echo",
      "cat /etc/localtime/ 2>/dev/null || echo not a folder",
      "rm -f /etc/localtime 2>/dev/null || echo it stays",
      "test -L /etc/localtime && echo a link",
    ].join("\n"),
    out: lines("a link", "to a zone", "TZif", "TZif", "TZif", "not a folder", "it stays", "a link"),
  },
  {
    name: "links and dots lead to the files in /etc",
    script: [
      "mkdir sub shut",
      "ln -s /etc/hosts whole; ln -s ../etc/hosts short; ln -s /etc folder; ln -s whole again",
      "ln -s /etc/hosts/ slash; ln -s /etc/hosts shut/link",
      "for path in /etc/hosts whole short folder/hosts again //etc//hosts /work/../etc/./hosts \\",
      "  sub/../../etc/hosts sub/../whole folder/../etc/hosts; do",
      "  cmp $path /etc/hosts && echo yes",
      "done | uniq -c | tr -s ' '",
      "for path in etc/hosts /etc/hosts/ slash folder/Hosts /etc/hosts/x; do",
      "  cat $path 2>/dev/null || echo no $path",
      "done",
      "chmod 0 shut; cat shut/link 2>/dev/null || echo no shut/link; chmod 700 shut",
      "grep -q '^127.0.0.1.*localhost' whole && echo it knows itself",
    ].join("\n"),
    out: lines(
      " 10 yes",
      "no etc/hosts",
      "no /etc/hosts/",
      "no slash",
      "no folder/Hosts",
      "no /etc/hosts/x",
      "no shut/link",
      "it knows itself",
    ),
    shells: [Shell.Dash, Shell.Bash],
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
  },
]
export default cases
