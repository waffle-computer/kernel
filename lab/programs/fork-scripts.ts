/** Ordinary commands, to see which of them make a program fork. */
export interface ForkScript {
  readonly script: string
  /** Only `bash` knows it. */
  readonly bash?: true
}
/** What a shell does when it has another command after it, because the last one of `-c` replaces the shell. */
const THEN = "; :"
const SIMPLE: readonly string[] = [
  "echo a", "cd /tmp", "x=1", "test -d /tmp", "f() { echo a; }; f", "clear >/dev/null", "exec clear >/dev/null",
  "clear | cat >/dev/null", "echo a | cat >/dev/null", "echo a | while read x; do echo $x; done | cat >/dev/null",
  "x=$(echo a)", "x=$(clear)", "x=$(echo a | cat)", "x=`cat /dev/null`", "(cd /tmp)", "(clear >/dev/null)", "{ clear; } >/dev/null", "clear >/dev/null & wait", "(sleep 0; echo a) & wait",
  "cat >/dev/null <<E\na $(echo b)\nE\n:", "if clear >/dev/null; then clear >/dev/null; fi", "for i in 1 2; do clear >/dev/null; done", "while clear >/dev/null; do break; done",
  "until clear >/dev/null; do :; done", "case $(echo a) in a) clear >/dev/null;; esac", "clear >/dev/null && clear >/dev/null || clear >/dev/null", "! clear >/dev/null", "f() { clear >/dev/null; }; f", "f() { x=$(clear); }; f",
  "eval 'clear >/dev/null'", "echo 'clear >/dev/null; x=$(echo a)' >/tmp/s; . /tmp/s", "sh /tmp/s", "trap 'clear >/dev/null' EXIT; :", "trap 'clear >/dev/null; x=$(echo a)' USR1; kill -USR1 $$", "command clear >/dev/null",
  "echo a >$(echo /tmp/x)", "echo ${y:-$(echo a)}", "x=$(( $(echo 1) + 1 ))", "nothere 2>/dev/null", "find /tmp -name x -exec echo {} \\;", "ls /tmp | xargs echo", "env clear >/dev/null", "seq 3 | sort | head -n 1 | wc -l",
]
const BASH: readonly string[] = [
  "cat <(echo a)", "read x < <(echo a)", "echo a > >(cat >/dev/null)", "coproc cat; exec {COPROC[1]}>&-; wait", "time clear >/dev/null", "[[ $(echo a) == a ]]", "a=($(echo 1 2)); echo ${#a[@]}", "for ((i=$(echo 0); i<2; i++)); do clear >/dev/null; done",
  "mapfile -t a < <(echo 1)", "select x in 1; do clear >/dev/null; break; done <<<1", "compgen -c cle", "echo a |& cat >/dev/null", "x=$(<\\/etc/x)", "f() ( clear >/dev/null ); f", "shopt -s lastpipe; echo a | read x", "set -o pipefail; clear | cat >/dev/null",
]
export const FORK_SCRIPTS: readonly ForkScript[] = SIMPLE.map((script): ForkScript => ({ script: script + (script.endsWith(":") ? "" : THEN) })).concat(BASH.map((script) => ({ script: script + THEN, bash: true })))

const NAMED = "export GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL=a@b.c GIT_COMMITTER_NAME=a GIT_COMMITTER_EMAIL=a@b.c GIT_CONFIG_NOSYSTEM=1"
/** Each one goes on where the last one stopped. */
export const GIT_SCRIPTS: readonly string[] = [
  "rm -rf /work/r && mkdir /work/r && cd /work/r && git init -q -b main",
  "cd /work/r && git config user.name a && git config user.email a@b.c", "cd /work/r && echo 1 >a && git add a", "cd /work/r && git status --short", "cd /work/r && git diff --cached --stat",
  "cd /work/r && git commit -q -m one", "cd /work/r && git log --oneline", "cd /work/r && git show --stat", "cd /work/r && git switch -q -c b", "cd /work/r && echo 2 >b && git add b && git commit -q -m two", "cd /work/r && git switch -q main",
  "cd /work/r && git merge -q --no-edit b", "cd /work/r && echo 3 >>a && git stash -q", "cd /work/r && git stash pop -q", "cd /work/r && git commit -q -am three", "cd /work/r && git branch", "cd /work/r && git tag x", "cd /work/r && git rebase -q b",
  "cd /work/r && git checkout -q HEAD~1 -- a", "cd /work/r && git reset -q --hard", "cd /work/r && git rm -q b", "cd /work/r && git grep 1", "cd /work/r && git blame a", "cd /work/r && git clone -q . ../c", "cd /work/c && git fetch -q", "cd /work/c && git pull -q", "cd /work/r && git gc -q",
  "cd /work/r && git config alias.s '!echo a' && git s", "cd /work/r && mkdir -p .git/hooks && cp /usr/bin/clear .git/hooks/pre-commit && printf '#!/bin/sh\\nexit 0\\n' >.git/hooks/pre-commit && git commit -q --allow-empty -m four", "cd /work/r && rm .git/hooks/pre-commit; EDITOR='clear >/dev/null #' git commit -q --allow-empty --amend", "cd /work/r && GIT_PAGER='cat >/dev/null' git -p log", "cd /work/r && echo 4 >>a && git diff", "cd /work/r && git worktree add -q ../w", "cd /work/r && git -c maintenance.autoDetach=false commit -q -am five", "cd /work/r && git -c maintenance.auto=false commit -q --allow-empty -m six",
].map((script) => `${NAMED}; ${script}`)

const PLAIN = ["clear\n", "echo $(echo a)\n", "clear | cat\n", "sleep 0 &\n", "wait\n", "for i in 1 2; do clear; done\n"]
/** What is typed at a prompt. A line of `bash` can fork before it is entered. */
export const TYPED: Readonly<Record<string, readonly string[]>> = {
  dash: PLAIN.concat("PS1='$(echo x)@> '\n", "clear\n", "exit\n"),
  bash: PLAIN.concat("fc -l\n", "PS1='$(echo x)@> '\n", "clear\n", "PROMPT_COMMAND='x=$(clear)'\n", ":\n", "c() { COMPREPLY=($(echo word)); }; complete -F c foo\n", "foo \t", "\n", "bind -x '\"\\C-t\": clear'\n", "\x14", "\n", "trap 'x=$(echo a)' INT\n", "exit\n"),
}
