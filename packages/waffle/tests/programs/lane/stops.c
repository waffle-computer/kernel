/* A program that is stopped does nothing until it goes on, whatever it was doing, and its parent hears of both. */
#include "other-half.h"

/* Long enough to see that nothing comes. */
#define QUIET 100
#define TIMES 20
static int from_child[2], to_child[2];

/* The other half. Its ends of the pipes have the numbers of this half. */
static int busy(int out) {
  volatile unsigned rounds = 0;
  for (;;) {
    if (write(out, ".", 1) != 1) return 1;
    for (int i = 0; i < 100000; i++) rounds++;
  }
}
static int computes(int out) {
  volatile unsigned rounds = 0;
  write(out, "r", 1);
  for (;;) rounds++;
}
static int answers(int out, int in) {
  char word;
  write(out, "r", 1);
  while (read(in, &word, 1) == 1) write(out, &word, 1);
  return 0;
}
static int sleeps(int out) {
  write(out, "r", 1);
  rest(QUIET / 2);
  return 6;
}
static int stops_itself(void) {
  raise(SIGSTOP);
  _exit(7);
}

static pid_t begin(const char *role) {
  char word[32];
  pipe(from_child), pipe(to_child);
  snprintf(word, sizeof word, "%d %d", from_child[1], to_child[0]);
  return start(role, word);
}
static void hears(pid_t child, int which) {
  int status = -1;
  while (waitpid(child, &status, which) < 0 && errno == EINTR) {}
  if (WIFSTOPPED(status)) printf("stopped by %d\n", WSTOPSIG(status));
  else if (WIFCONTINUED(status)) printf("it goes on\n");
  else if (WIFSIGNALED(status)) printf("ended by %d\n", WTERMSIG(status));
  else printf("exit %d\n", WEXITSTATUS(status));
}
/* How many bytes come within `ms`. */
static int comes(int ms) {
  struct pollfd waits = {.fd = from_child[0], .events = POLLIN};
  char bytes[4096];
  int all = 0;
  while (poll(&waits, 1, ms) > 0) all += read(from_child[0], bytes, sizeof bytes);
  return all;
}
static void one(void) {
  char word = 0;
  if (read(from_child[0], &word, 1) != 1) printf("its pipe has ended\n");
}
static void stop(pid_t child) {
  kill(child, SIGSTOP);
  hears(child, WUNTRACED);
}
static void go_on(pid_t child) {
  kill(child, SIGCONT);
  hears(child, WCONTINUED);
}
static void finish(void) {
  close(from_child[0]), close(from_child[1]), close(to_child[0]), close(to_child[1]);
}

static void while_it_writes(void) {
  pid_t child = begin("busy");
  one();
  stop(child);
  comes(0);
  printf("while it is stopped: %d\n", comes(QUIET));
  go_on(child);
  one();
  stop(child);
  kill(child, SIGKILL);
  hears(child, 0);
  finish();
}
static void while_it_computes(void) {
  pid_t child = begin("computes");
  one();
  stop(child);
  go_on(child);
  stop(child);
  kill(child, SIGTERM);
  printf("a signal ends it: %d\n", waitpid(child, NULL, WNOHANG) == child);
  kill(child, SIGCONT);
  hears(child, 0);
  finish();
}
static void while_it_waits(void) {
  pid_t child = begin("answers");
  one();
  stop(child);
  write(to_child[1], "a", 1);
  printf("answers while it is stopped: %d\n", comes(QUIET));
  go_on(child);
  one();
  printf("and then\n");
  kill(child, SIGKILL);
  hears(child, 0);
  finish();
}
static void while_it_sleeps(void) {
  pid_t child = begin("sleeps");
  one();
  stop(child);
  rest(QUIET);
  printf("it ends while it is stopped: %d\n", waitpid(child, NULL, WNOHANG) == child);
  kill(child, SIGCONT);
  hears(child, 0);
  finish();
}
static void by_itself(void) {
  int heard = 0;
  for (int i = 0; i < TIMES; i++) {
    int status = 0;
    pid_t child = start("itself", "");
    waitpid(child, &status, WUNTRACED);
    if (!WIFSTOPPED(status)) continue;
    kill(child, SIGCONT);
    waitpid(child, &status, 0);
    heard += WIFEXITED(status) && WEXITSTATUS(status) == 7;
  }
  printf("stops itself: %d of %d\n", heard, TIMES);
}

int main(int count_, char **arguments) {
  self = arguments[0];
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (count_ == 3) {
    const char *role = arguments[1];
    int out = 0, in = 0;
    sscanf(arguments[2], "%d %d", &out, &in);
    if (!strcmp(role, "busy")) return busy(out);
    if (!strcmp(role, "computes")) return computes(out);
    if (!strcmp(role, "answers")) return answers(out, in);
    if (!strcmp(role, "sleeps")) return sleeps(out);
    return stops_itself();
  }
  while_it_writes();
  while_it_computes();
  while_it_waits();
  while_it_sleeps();
  by_itself();
  return 0;
}
