/** Files that several processes use at once, with what a real system prints. */
export type Script = readonly [script: string, out: string, status?: number]

const APPENDS = 200
const LINE = 32
export const FILE_CASES: readonly Script[] = [
  ["files placed p 3; wc -c <p; rm p", "right\n3145728\n"],
  // One description after `fork`: nothing is overwritten, and the position is after everything.
  [
    "files shared s 200; cat s | wc -l; grep -c ^p s; grep -c ^c s; rm s",
    "6400 6400\n400\n200\n200\n",
  ],
  ["seq 1 20000 >n; files readers n; wc -c <n; rm n", "4836914 108894\n108894\n"],
  [
    `for m in a b c d; do files append log $m ${APPENDS} & done; wait; wc -c <log; sort -u log | wc -l; for m in a b c d; do grep -c "^$m" log; done; rm log`,
    `${4 * APPENDS * LINE}\n${4 * APPENDS}\n${`${APPENDS}\n`.repeat(4)}`,
  ],
  ["files unlinked u; [ -e u ] || echo gone", "still here\n0\ngone\n"],
  ["(echo a; echo b) >f; (echo c; echo d) >>f; cat f; rm f", "a\nb\nc\nd\n"],
  ["seq 1 5 >f; { read x; read y; echo $x $y; cat; } <f; rm f", "1 2\n3\n4\n5\n"],
  [
    "exec 3>f; echo 1 >&3; (echo 2 >&3); cat /dev/null >&3; echo 3 >&3; exec 3>&-; cat f; rm f",
    "1\n2\n3\n",
  ],
  ["exec 3>f 4>&3; echo ab >&3; echo cd >&4; exec 3>&- 4>&-; cat f; rm f", "ab\ncd\n"],
  ["echo one >f; exec 3<f; rm f; echo two >f; cat <&3; cat f; rm f", "one\ntwo\n"],
  ["set -C; echo x >f; (echo y >f) 2>/dev/null; echo $?; cat f; rm f", "2\nx\n"],
  ["i=0; while [ $i -lt 50 ]; do echo $i >>f; i=$((i+1)); done; wc -l <f; rm f", "50\n"],
  [
    "for i in 1 2 3 4; do (j=0; while [ $j -lt 50 ]; do echo $i >>f; j=$((j+1)); done) & done; wait; wc -l <f; sort f | head -n 51 | wc -l; rm f",
    "200\n51\n",
  ],
  [
    "mkdir d; cd d; echo here >f; cd ..; cat d/f; rm -r d; cat d/f 2>/dev/null; echo $?",
    "here\n1\n",
  ],
  [
    "mkdir -p a/b; for i in 1 2 3 4 5 6; do echo $i >a/b/$i; done; cp -r a c & cp -r a e & wait; cat c/b/* e/b/* | sort | wc -l; find c e -type f | wc -l; rm -r a c e",
    "12\n12\n",
  ],
  ["echo 12345678 >f; echo ab 1<>f; cat f; rm f", "ab\n45678\n"],
  [
    "seq 1 100000 >f; sort -rn f | head -n 2; wc -c <f; >f; wc -c <f; rm f",
    "100000\n99999\n588895\n0\n",
  ],
]
