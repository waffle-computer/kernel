/*
 * `fork`, `posix_spawn` and `exec` while the page has no memory for another program. Each may say ENOMEM, and then the one
 * that asked goes on. None may say that all is well and then let the new program disappear. Somebody outside takes the memory
 * once this says "ready", and gives it back once it says "refused". See `tests/page/processes/no-memory.ts`.
 */
#include "common.h"
#include <signal.h>
#include <spawn.h>

enum { MOST = 24, HOLD = 10, BEGUN = 11, TRIES = 2000, ROUNDS = 200, AT_ONCE = 6 };
enum { RUNS = 'r', WORKS = 0, VANISHED = -1 };
extern char **environ;
static char *const stays[] = {"no-memory", "stays", NULL};
static int hold[2], begun[2], orders[2];
static pid_t alive[MOST + ROUNDS], candidate;

/* They stay until the first process lets go of `hold`. So each needs a memory of its own. */
static void stay(void) {
  tell(BEGUN, RUNS);
  close(BEGUN);
  hear(HOLD);
  _exit(0);
}
static void only_ends(void) {
  close(hold[1]);
  close(begun[0]);
  close(orders[1]);
}
/* 0 once it runs, its error, or that it is gone without a word. */
static int answer_of(pid_t child) {
  struct pollfd told = {begun[0], POLLIN, 0};
  int status;
  while (poll(&told, 1, 5) <= 0)
    if (waitpid(child, &status, WNOHANG) == child) return VANISHED;
  char what = hear(begun[0]);
  return what == RUNS ? WORKS : what;
}
static int by_fork(pid_t *child) {
  *child = fork();
  if (*child < 0) return errno;
  if (*child != 0) return answer_of(*child);
  only_ends();
  stay();
  return FAULT;
}
static int by_spawn(pid_t *child) {
  int error = posix_spawn(child, path_of("no-memory"), NULL, NULL, stays, environ);
  return error ? error : answer_of(*child);
}
/* A child that was there before tries it, because an `exec` that works ends the one that asks. */
static void begin_candidate(void) {
  two_ends(orders);
  fcntl(orders[0], F_SETFD, FD_CLOEXEC);
  fcntl(orders[1], F_SETFD, FD_CLOEXEC);
  candidate = checked(fork());
  if (candidate != 0) {
    close(orders[0]);
    return;
  }
  only_ends();
  while (hear(orders[0]) != 0) {
    execv(path_of("no-memory"), stays);
    tell(BEGUN, (char)errno);
  }
  _exit(FAULT);
}
static int by_exec(pid_t *child) {
  if (candidate == 0) begin_candidate();
  *child = candidate;
  tell(orders[1], 'x');
  int answer = answer_of(candidate);
  if (answer != WORKS && answer != VANISHED) return answer;
  close(orders[1]);
  candidate = 0;
  return answer;
}

static const struct {
  const char *name;
  int (*start)(pid_t *child);
} ways[] = {{"spawn", by_spawn}, {"fork", by_fork}, {"exec", by_exec}};
enum { SPAWN, FORK, EXEC, WAYS };

/* A new pipe for the next ones, so that those from before hear the end of theirs. */
static void let_go(void) {
  if (hold[1] > 0) close(hold[1]);
  close(HOLD);
  two_ends(hold);
  must(dup2(hold[0], HOLD), "dup2");
  close(hold[0]);
  fcntl(hold[1], F_SETFD, FD_CLOEXEC);
}
/* Starts programs that stay, until one is refused or there are `most`, and lets them go. */
static int fill(int way, int most) {
  int count = 0, answer = WORKS, wrong = 0;
  while (count < most && (answer = ways[way].start(&alive[count])) == WORKS) count++;
  let_go();
  for (int at = 0; at < count; at++) wrong += strcmp(end_of(alive[at]), "exited with 0") != 0;
  if (wrong) printf("%s: %d of %d that ran ended badly\n", ways[way].name, wrong, count);
  return answer;
}
static int is_one_gone(int count) {
  for (int at = 0; at < count; at++)
    if (waitpid(alive[at], NULL, WNOHANG) == alive[at]) return 1;
  return 0;
}
/* How many of these say that they run. They stay, so none may end before. */
static int running(int count) {
  struct pollfd told = {begun[0], POLLIN, 0};
  int ran = 0;
  while (ran < count)
    if (poll(&told, 1, 5) > 0) ran += hear(begun[0]) == RUNS;
    else if (is_one_gone(count)) break;
  return ran;
}
/* Each of them runs, or whoever starts it hears that it can't. */
static void spawn_at_once(void) {
  int count = 0;
  for (int tries = 0; tries < AT_ONCE; tries++)
    if (posix_spawn(&alive[count], path_of("no-memory"), NULL, NULL, stays, environ) == 0) count++;
  int ran = running(count);
  let_go();
  printf("several at once: %s\n", ran == count ? "right" : "one of them is gone");
  if (ran == count)
    for (int at = 0; at < count; at++) end_of(alive[at]);
}
static void say(int way, int answer) {
  if (answer == VANISHED) printf("%s: it says that all is well, and the program is gone\n", ways[way].name);
  else printf("%s: %s\n", ways[way].name, answer == WORKS || answer == ENOMEM ? "right" : error_name(answer));
}
static void works_again(int way) {
  int error = ENOMEM;
  pid_t child;
  for (int tries = 0; tries < TRIES && error != WORKS; tries++) {
    error = ways[way].start(&child);
    if (error != WORKS) rest(5);
  }
  printf("%s again: %s\n", ways[way].name, error == VANISHED ? "it is gone" : error_name(error));
}

int main(int count, char **args) {
  begin();
  if (count > 1 && strcmp(args[1], "stays") == 0) stay();
#ifdef __linux__
  puts("nobody takes all of a real computer's memory for this");
  return 1;
#endif
  close_others();
  two_ends(begun);
  must(dup2(begun[1], BEGUN), "dup2");
  close(begun[1]);
  let_go();
  fcntl(begun[0], F_SETFD, FD_CLOEXEC);
  for (int way = 0; way < WAYS; way++) works_again(way);
  let_go();
  begin_candidate();
  puts("ready");
  /* Until the memory is gone, there is always room for one more. The kernel may keep the instances of those that ran together,
   * so each round starts one more than the last, and that one needs a new memory. */
  int answer = WORKS;
  for (int round = 0; round < ROUNDS && answer == WORKS; round++) answer = fill(SPAWN, MOST + round);
  say(SPAWN, answer);
  printf("a program was refused: %d\n", answer != WORKS);
  /* A page may have what a fork needs already. */
  say(FORK, fill(FORK, MOST));
  say(EXEC, fill(EXEC, 1));
  spawn_at_once();
  puts("refused");
  for (int way = 0; way < WAYS; way++) works_again(way);
  return 0;
}
