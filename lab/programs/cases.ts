/**
 * Every released program with something useful to do. Each script runs in a fresh, empty `/work`, under `dash` and under
 * `bash`. `expected.ts` ran the same scripts on Linux, and its answers are in `expected.json`.
 */
export interface Case {
  /** The program this is about. */
  readonly id: string
  readonly script: string
  /** Only for `bash`. */
  readonly bash?: boolean
  /** Answer instead of Linux's, where our program is another implementation or knows more about the machine. */
  readonly out?: string
}
const raw = String.raw
const of = (id: string, ...scripts: readonly string[]): Case[] => scripts.map((script) => ({ id, script }))
const only = (...scripts: readonly string[]): Case[] => scripts.map((script) => ({ id: "bash", script, bash: true }))

/** `cp -s` and `umask`, because the release has no `ln` and no `chmod`. */
const TREE = "mkdir -p t/a/b t/c; seq 1 50 >t/a/one; seq 40 90 >t/a/b/two; echo 'hello world' >t/c/three; (cd t/c; cp -s ../a/one link)"

export const CASES: readonly Case[] = [
  ...of("awk",
    raw`printf 'a 1\nb 2\na 3\n' | awk '{s[$1]+=$2} END {print s["a"], s["b"], NR}'`,
    raw`seq 1 1000 | awk 'BEGIN{OFS="-"} $1%250==0 {print $1,sqrt($1*4); n++} END{printf "%05.1f %s\n", n, toupper("done")}'`,
    raw`awk 'BEGIN { while (("echo x; echo y" | getline line) > 0) print "got", line; close("echo x; echo y"); print "b\na" | "sort"; close("sort"); system("echo from system; exit 3"); print "end" }'`,
    raw`printf 'one,two\nthree,four\n' >f; awk -F, -v n=2 '{print $n > "out"} END{close("out"); while((getline l < "out")>0) print "r", l}' f; cat out`,
    raw`echo "foo bar foo" | awk '{gsub(/foo/,"[&]"); print; print match($0,/bar/), length($0), substr($0,3,4); exit 7}'; echo $?`),
  ...of("b2sum", "printf abc >f; b2sum f; b2sum f >s; b2sum -c s; seq 1 100000 | b2sum"),
  ...of("cat", "printf 'a\\n\\nb\\n' >f; cat f f - <f; cat -n f; cat nosuch 2>/dev/null; echo $?", "seq 1 30000 >f; cat f f f | wc", "cat -A <<X\na\tb\nX"),
  ...of("cksum", "printf abc >f; cksum f; seq 1 100000 | cksum"),
  ...of("clear", "clear"),
  ...of("cmp", "echo abc >a; echo abd >b; cmp a b; echo $?; cmp a a; echo $?; cmp -s a b; echo $?; cmp -l a b; cmp a nosuch 2>/dev/null; echo $?"),
  ...of("cp",
    `${TREE}; cp -r t u; diff -r t u && echo same; cp t/a/one x; cp x y; cmp x y && echo eq; cp nosuch z 2>/dev/null; echo $?; cp t z 2>/dev/null; echo $?`,
    "umask 026; echo a >a; touch -d '2020-01-02 03:04:05 UTC' a; cp -p a b; ls -l b | cut -c1-10; date -u -r b +%s",
    `${TREE}; cp -a t u; ls -l u/c | grep -c '^l'; cat u/c/link | wc -l; cp t/a/one t/c/three u; ls u`,
    "seq 1 200000 >big; cp big big2; cmp big big2 && wc -c <big2; echo old >f; cp -f big f; wc -l <f"),
  ...of("cut", "printf 'a:b:c\\nd:e:f\\n' | cut -d: -f2-; echo abcdef | cut -c2-4,6; printf 'x\\ty\\n' | cut -f2"),
  { id: "dash", out: "<a>\n<b c>\n2\n3\nin s one\ngot line\n", script: raw`dash -c 'set -- a "b c"; for x; do echo "<$x>"; done; echo $#'; dash -c 'exit 3'; echo $?; echo 'echo in $0 $1' >s; dash s one; echo 'read x; echo got $x' >r; echo line | dash r` },
  ...of("dash", raw`x=$(cat <<X
one $((1+2)) $(echo sub)
X
); echo "$x"; cat <<'X' | wc -l
$no
`+"`no`\nX\n", "umask 027; echo >f; ls -l f | cut -c1-10; umask; ulimit -n 20; ulimit -n; sh -c 'ulimit -n'",
    raw`f() { local a=$1; [ $a -le 1 ] && { echo 1; return; }; echo $((a * $(f $((a-1))))); }; f 10; getopts ab: o -b val; echo $o $OPTARG; case abc in a*c) echo glob;; esac; echo ${"${"}x:-def} ${"${"}PATH%%:*}`,
    "seq 1 5 | while read a; do echo $a; done | tail -n 2; { echo out; echo err >&2; } 2>&1 | sort; (cd /tmp; pwd); pwd; exec 5>f; echo five >&5; exec 5>&-; cat f; test -s f && echo big",
    "sleep 5 & p=$!; kill $p; wait $p; echo $?; (exit 4) & wait $!; echo $?; trap 'echo usr1' USR1; kill -USR1 $$; echo after; trap - USR1; (kill -9 $(sh -c 'echo $PPID')); echo $?"),
  ...of("date", "date -u -d @1700000000 +%Y-%m-%dT%H:%M:%S; date -u -d '2024-02-29 12:00:00 UTC' +%s; touch -d @86400 f; date -u -r f +%F; [ $(date +%s) -gt 1700000000 ] && echo now"),
  ...of("dd", "seq 1 1000 | dd bs=100 count=2 2>/dev/null | wc -c; dd if=/dev/zero of=z bs=1024 count=100 2>/dev/null; wc -c <z; printf XY | dd of=z bs=1 seek=10 conv=notrunc 2>/dev/null; wc -c <z; head -c 12 z | tail -c 2"),
  ...of("diff", raw`printf 'a\nb\nc\n' >a; printf 'a\nx\nc\nd\n' >b; diff a b; echo $?; diff -u a b | tail -n +3; diff a a; echo $?`, `${TREE}; cp -r t u; echo more >>u/a/one; rm u/c/three; diff -rq t u; echo $?`,
    "seq 1 5000 >a; seq 1 5000 | sed 's/77$/x/' >b; diff a b | wc; diff -y -W 20 a b | wc -l"),
  ...of("echo", "/usr/bin/echo -n a; /usr/bin/echo b c; /usr/bin/echo"),
  ...of("env", "env -i A=1 B='2 3' env; env X=y sh -c 'echo $X'; env -u HOME sh -c 'echo ${HOME-none}'; env nosuch 2>/dev/null; echo $?; env false 2>/dev/null; env sh -c 'exit 5'; echo $?"),
  ...of("find",
    `${TREE}; find t | sort; find t -name 't*' -type f | sort; find t -type l; find t -size +0 -type f | wc -l; find t -maxdepth 1 | sort`,
    `${TREE}; find t -type f -exec wc -l {} \\; | sort; find t -type f -exec cat {} + | wc -l; find t -name one -delete; find t -type f -print0 | xargs -0 ls | sort; find nosuch 2>/dev/null; echo $?`,
    "mkdir d; touch -d '2001-01-01' d/old; touch d/new; find d -type f -mtime +100; find d -newer d/old -type f; find d -empty | sort"),
  ...of("git", "git init -q . && git config user.name a && git config user.email a@b.c && echo x >f && git add f && git commit -q -m one && git log --format=%s && git status --short && git ls-files", "git --version | cut -d' ' -f1-2"),
  ...of("grep",
    raw`printf 'one\ntwo\nthree\n' >f; grep -n t f; grep -c o f; grep -v o f; grep -E '^(one|three)$' f; grep zzz f; echo $?; grep -q one f; echo $?; grep x nosuch 2>/dev/null; echo $?`,
    `${TREE}; grep -r 45 t | sort; grep -rl hello t; grep -Eo '[0-9]+5' t/a/one | tail -n 1; grep -i HELLO t/c/three; seq 1 100 | grep -A1 -B1 '^50$'`),
  ...of("head", "seq 1 100 | head -n 3; seq 1 100 >f; head -c 5 f; head -n -98 f; head -n1 f f"),
  ...of("jq", raw`echo '{"a":[1,2,{"b":"x"}],"c":null}' | jq -c '.a[2].b, (.a|length), .c'; echo '[3,1,2]' | jq -c 'sort, add, map(.*2)'; jq -n '{a:1}'; echo '{' | jq . 2>/dev/null; echo $?`,
    raw`seq 1 2000 | jq -s 'map(select(. % 7 == 0)) | add'; echo '{"k":"v"}' | jq -r 'to_entries[] | "\(.key)=\(.value)"'`),
  ...of("ls", `${TREE}; ls t; ls -a t; ls -1 t/a; ls -R t; ls -l t/a/one | cut -c1-10; ls nosuch 2>/dev/null; echo $?; ls -d t/*/`, "touch b a c; mkdir d; ls -F; ls -r; touch -d 2001-01-01 b; ls -t | tail -n 1; ls | cat"),
  ...of("md5sum", "printf abc >f; md5sum f; md5sum f >s; md5sum -c s; seq 1 200000 | md5sum"),
  ...of("mkdir", "mkdir a; mkdir a 2>/dev/null; echo $?; mkdir -p a/b/c; mkdir -m 700 p; ls -ld p | cut -c1-10; mkdir x/y 2>/dev/null; echo $?; find . | sort"),
  ...of("mv", "echo 1 >a; mv a b; cat b; mkdir d; mv b d; cat d/b; mv d e; ls e; echo 2 >x; echo 3 >y; mv x y; cat y; mv nosuch z 2>/dev/null; echo $?; mkdir k; mv e k; find k | sort", "seq 1 40000 >/tmp/mvf; mv /tmp/mvf here; wc -l <here; ls /tmp/mvf 2>/dev/null; echo $?"),
  ...of("nl", "printf 'a\\n\\nb\\n' | nl; printf 'a\\nb\\n' | nl -ba -w2 -s:"),
  ...of("rm", `${TREE}; rm t/c/link; rm t 2>/dev/null; echo $?; rm -r t/a; ls t; rm -rf t nosuch; echo $?; ls | wc -l; rm nosuch 2>/dev/null; echo $?`, "mkdir d; i=0; while [ $i -lt 300 ]; do : >d/f$i; i=$((i+1)); done; ls d | wc -l; rm d/f1*; ls d | wc -l; rm -rf d; [ -e d ] || echo gone"),
  ...of("rg", `${TREE}; rg hello t; rg -c 5 t | sort; rg -n '^4[0-2]$' t/a/one; rg zzz t; echo $?; rg --files t | sort; rg -l 45 t | sort; echo 'foo bar' | rg -o 'b.r'`),
  { id: "rg-threads", out: "t/a/b/two:14\nt/a/one:6\n", script: `${TREE}; rg-threads -c 5 t | sort` },
  ...of("sed",
    raw`printf 'one\ntwo\nthree\n' >f; sed 's/o/0/g' f; sed -n '2p' f; sed '1d;$s/t/T/' f; sed -E 's/(t)(.)/\2\1/' f; sed -i 's/one/1/' f; cat f`,
    raw`seq 1 20 | sed -n '/5/,/8/p'; seq 1 3 | sed 'a\
x'; seq 1 4 | sed 'N;s/\n/+/'; seq 1 3 | sed '1!G;h;$!d'; echo a/b | sed 's|/|-|;y/ab/AB/'; seq 1 9 | sed -e '3q'`),
  ...of("seq", "seq 3; seq 2 2 6; seq 5 -2 1; seq -s, 1 5; seq -w 8 10; seq 0 0.5 1"),
  ...["1", "224", "256", "384", "512"].flatMap((bits) => of(`sha${bits}sum`, `printf abc >f; sha${bits}sum f; sha${bits}sum f >s; sha${bits}sum -c s; seq 1 100000 | sha${bits}sum`)),
  ...of("sleep", "sleep 0; echo $?; sleep 0.05 && echo slept; sleep x 2>/dev/null; echo $?"),
  ...of("sort", "printf 'b 2\\na 10\\nc 1\\n' >f; sort f; sort -k2n f; sort -r f; sort -t' ' -k2 f; printf '3\\n1\\n3\\n' | sort -u; printf '10\\n9\\n' | sort -n -c 2>/dev/null; echo $?; sort -o f f; cat f",
    "seq 1 60000 | sort -R | sort -n | cksum; seq 1 60000 | sort | cksum; seq 1 300000 | sort -rn | head -n 1; printf '1K\\n2M\\n3\\n' | sort -h; printf 'v1.10\\nv1.9\\n' | sort -V", "seq 1 200000 >f; sort -S 100K f | cksum; ls /tmp | wc -l"),
  ...of("sum", "printf abc | sum; printf abc | sum -s"),
  ...of("tail", "seq 1 100 | tail -n 3; seq 1 100 >f; tail -c 5 f; tail -n +98 f; tail -n1 f f; seq 1 200000 | tail -n 1"),
  ...of("tar",
    `${TREE}; tar cf t.tar t; tar tf t.tar | sort; mkdir x; cd x; tar xf ../t.tar; cd ..; diff -r t x/t && echo same; ls -l x/t/c/link | cut -c1`,
    `umask 026; ${TREE}; touch -d '2010-10-10 10:10:10 UTC' t/a/one t/a; tar cf - t | (mkdir y; cd y; tar xf -); ls -l y/t/a/one | cut -c1-10; date -u -r y/t/a/one +%s; date -u -r y/t/a +%s`,
    `${TREE}; tar czf t.tgz t; tar tzf t.tgz | wc -l; mkdir z; tar xzf t.tgz -C z; cat z/t/a/one | wc -l; tar cf u.tar -C t a; tar tf u.tar | head -n 1; tar xf u.tar -O a/one 2>/dev/null | tail -n 1`),
  ...of("touch", "touch a; ls; touch -c b; ls; touch -d '2020-05-05 00:00:00 UTC' a; date -u -r a +%s; touch -r a c; date -u -r c +%s; touch x/y 2>/dev/null; echo $?; touch -a a; date -u -r a +%s; touch -m a; [ $(date -r a +%s) -gt 1700000000 ] && echo new"),
  ...of("tr", "echo hello | tr a-y b-z; echo hello | tr -d l; echo aabbcc | tr -s a-c; echo 'a b' | tr ' ' '\\n'; seq 1 50000 | tr '\\n' ' ' | wc -c; echo abc | tr -c 'ab\\n' x"),
  ...of("uniq", "printf 'a\\na\\nb\\na\\n' >f; uniq f; uniq -c f; uniq -d f; uniq -u f; sort f | uniq -c | sort -rn | head -n 1"),
  ...of("wc", "printf 'a b\\nc\\n' >f; wc f; wc -l f f; wc -c <f; wc -w <f; seq 1 300000 | wc; printf 'h\\303\\251\\n' | wc -c"),
  ...of("which", "which cat; which sh cat | wc -l; which nosuch 2>/dev/null; echo $?"),
  ...of("xargs",
    "seq 1 10 | xargs; seq 1 10 | xargs -n 4; echo 'a b' | xargs -n1 echo x; seq 1 3 | xargs -I{} echo '<{}>'; echo nosuch | xargs ls 2>/dev/null; echo $?",
    "seq 1 2000 | xargs echo | wc; seq 1 20 | xargs -P 4 -n 1 sh -c 'echo $0' | sort -n | tail -n 2; printf 'a\\0b c\\0' | xargs -0 -n1 echo; : | xargs echo none; seq 1 3 | xargs sh -c 'exit 1'; echo $?"),
  ...of("python",
    raw`python3 -c 'import sys; print(sum(range(10**5)), sys.version_info >= (3, 13), sys.argv)' a b; python3 -c 'raise SystemExit(4)'; echo $?; echo 'print(input()[::-1])' >r.py; echo abc | python3 r.py`,
    raw`cat >p.py <<'X'
import os, json, re, hashlib, tempfile, shutil, pathlib, collections, datetime, struct, zlib, random, csv, io, glob
p = pathlib.Path("d/e"); p.mkdir(parents=True); (p / "f.txt").write_text("héllo\nworld\n")
print((p / "f.txt").read_text().split(), sorted(os.listdir("d")), os.path.getsize("d/e/f.txt"))
os.rename("d/e/f.txt", "d/g"); print(glob.glob("d/*"), os.stat("d/g").st_mode & 0o777 == 0o644 or oct(os.stat("d/g").st_mode))
shutil.copytree("d", "k"); print(sorted(str(x) for x in pathlib.Path("k").rglob("*")))
print(json.dumps({"a": [1, 2.5, None]}), re.findall(r"\w+", "a bc"), hashlib.sha256(b"abc").hexdigest()[:16])
with tempfile.TemporaryDirectory() as t: open(t + "/x", "wb").write(zlib.compress(b"z" * 1000)); print(len(zlib.decompress(open(t + "/x", "rb").read())), os.path.exists(t))
print(os.path.exists(t), collections.Counter("abca").most_common(1), datetime.datetime(2024, 1, 31).isoformat(), struct.pack("<I", 7))
random.seed(5); print(random.randint(1, 100)); w = io.StringIO(); csv.writer(w).writerow([1, "a,b"]); print(w.getvalue().strip())
with open("s", "w+b") as f: f.write(b"0123456789"); f.seek(3); print(f.read(2)); f.truncate(4); print(os.fstat(f.fileno()).st_size, os.pread(f.fileno(), 2, 1), os.pwrite(f.fileno(), b"X", 0))
print(open("s").read()); shutil.rmtree("d"); print(os.path.exists("d")); os.utime("s", (5, 6)); print(os.stat("s").st_mtime); os.truncate("s", 1); print(open("s").read())
X
python3 p.py`,
    raw`cat >s.py <<'X'
import os, signal, time, select, sys
r, w = os.pipe2(0); os.write(w, b"ab"); print(select.select([r], [], [], 1)[0] == [r], os.read(r, 5))
t = time.monotonic(); time.sleep(0.03); print(time.monotonic() - t >= 0.03)
signal.signal(signal.SIGUSR1, lambda s, f: print("handler", s)); os.kill(os.getpid(), signal.SIGUSR1)
print(select.select([r], [], [], 0.02)[0]); print(os.getcwd(), os.getpid() > 0, os.cpu_count() > 0)
X
python3 s.py`,
    raw`cat >q.py <<'X'
import signal, time
signal.signal(signal.SIGALRM, lambda s, f: print("alarm", s)); signal.setitimer(signal.ITIMER_REAL, 0.05); time.sleep(0.2)
signal.setitimer(signal.ITIMER_REAL, 0.02, 0.02); signal.pause(); signal.pause(); print(signal.setitimer(signal.ITIMER_REAL, 0)[1]); print("end")
X
python3 q.py; python3 -c 'import signal, time; signal.setitimer(signal.ITIMER_REAL, 0.02); time.sleep(5)'; echo $?`),
  { id: "python", script: raw`cat >r.py <<'X'
import os
def run(*argv, **more): return os.waitstatus_to_exitcode(os.waitpid(os.posix_spawnp(argv[0], argv, {**os.environ, "V": "1"}, **more), 0)[1])
print(run("echo", "hi"), run("sh", "-c", "echo $V; exit 3"), flush=True)
print(run("cat", "nosuch", file_actions=[(os.POSIX_SPAWN_OPEN, 2, "err", os.O_WRONLY | os.O_CREAT, 0o644)]), os.path.getsize("err") > 0, flush=True)
r, w = os.pipe2(0); print(run("seq", "3", file_actions=[(os.POSIX_SPAWN_DUP2, w, 1), (os.POSIX_SPAWN_CLOSE, r)])); os.close(w); print(os.read(r, 99))
try: run("nosuch")
except FileNotFoundError as e: print("missing")
print(sum(run("true" if i % 2 else "sh", "-c", "exit 1") if i % 2 == 0 else 0 for i in range(40)))
X
python3 r.py` },
  { id: "init", out: "ran\n0\n", script: "/sbin/init --help >/dev/null 2>&1; [ $? -ne 126 ] && echo ran; sync; echo $?" },
  ...of("hostctl", "status >/dev/null 2>&1; [ $? -ne 126 ] && echo ran"),
  ...of("btop", "btop --version 2>/dev/null | wc -l"),
  ...only(
    raw`a=(1 2 3); a+=(4); echo ${"${"}#a[@]} ${"${"}a[@]:1:2} ${"${"}!a[@]}; declare -A m=([x]=1 [y]=2); m[z]=3; for k in $(printf '%s\n' "${"${"}!m[@]}" | sort); do echo $k=${"${"}m[$k]}; done`,
    raw`cat <<<"here string"; while read -r a b; do echo "$b-$a"; done < <(printf '1 2\n3 4\n'); diff <(seq 1 3) <(seq 1 4); echo $?; echo ${"${"}PIPESTATUS[*]}; false | true; echo ${"${"}PIPESTATUS[*]}`,
    raw`x=Hello; echo ${"${"}x,,} ${"${"}x^^} ${"${"}x/l/L} ${"${"}x//l/L} ${"${"}x:1:3} ${"${"}#x}; [[ $x =~ ^H(.*)o$ ]] && echo ${"${"}BASH_REMATCH[1]}; printf -v y '%03d' 7; echo $y; echo {a..e} {1..10..3} x{1,2}y`,
    raw`set -o pipefail; false | cat; echo $?; mapfile -t l < <(seq 1 5); echo ${"${"}l[4]} ${"${"}#l[@]}; read -r -t 5 v <<<"q"; echo $v; read -t 0.05 z < <(sleep 0.3); echo $?; echo $((2**20)) $((RANDOM >= 0)); time -p true 2>/dev/null; select i in a b; do echo $i; break; done <<<1 2>/dev/null`,
    raw`coproc cat 2>/dev/null; echo hi >&${"${"}COPROC[1]}; read -r l <&${"${"}COPROC[0]}; echo $l; exec {COPROC[1]}>&-; wait; f() { return 7; }; f; echo $?; trap 'echo exit' EXIT; shopt -s nullglob; echo *.none; touch a1 b2; echo ?[12]; set -- $(ls); echo $#; let z=3+4; echo $z; (( z > 5 )) && echo yes`,
    raw`for i in {1..50}; do echo $i & done | sort -n | tail -n 1; wait; sleep 0.05 & sleep 0.01 & wait -n; echo $?; jobs | wc -l; kill %1 2>/dev/null; wait; seq 1 3 | (while read x; do s=$((s+x)); done; echo $s); exec 3< <(echo fd); cat <&3; type cat | head -c 6; hash -r; compgen -c ca | grep -cx cat`),
]
