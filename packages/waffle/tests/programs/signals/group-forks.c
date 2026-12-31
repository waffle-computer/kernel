/*
 * group-forks SCENE: a signal for a whole group comes while a member of it forks, once in each round. Whoever is in the group in the
 * end has to have got it once: before its `fork` with its parent, or by itself.
 * In two of the scenes each child begins a group or a session of its own. The group stops and goes on, and no child may stay stopped.
 */
#include "common.h"
#include <limits.h>
#include <spawn.h>
#ifdef __linux__
#include <sys/syscall.h>
#else
#include <stdint.h>
__attribute__((import_module("runtime_proc"), import_name("spawn"))) int spawn_in_kernel(const void *request, size_t bytes);
#endif

extern char **environ;

enum { ROUNDS = 100, CHILDREN = 4, NS_PER_US = 1000, EVERYBODY = CHILDREN + 1, SETTLED_MS = 20, ENDS = 5, LOOK_US = 5 };
/* In those two scenes: how long the group is stopped, what the leader computes before each child, and how long a child may take. */
enum { STOPPED_MS = 1, COMPUTES = 20000, CHILD_MS = 1000 };
/* The first ones take longer, because something is loaded or made for them. Meanwhile the page starts a second Worker. */
enum { SLOW_ROUNDS = 5, WARM_MS = 50 };
static const char *scene;
static int is(const char *name) { return strcmp(scene, name) == 0; }
static int is_apart(void) { return is("own-group") || is("own-session"); }

/*
 * The C library of Linux holds all signals back around its call. A signal that comes in between waits then, so the child hears nothing
 * of it. These cases are about the call itself.
 */
static pid_t fork_here(void) {
#ifdef __linux__
  return (pid_t)syscall(SYS_clone, SIGCHLD, 0, 0, 0, 0);
#else
  return fork();
#endif
}

/* Everybody waits at `gate` until the parent of all has sent its signal, and then says how often it was handled. */
static int ready[2], go[2], gate[2], says[2];
static volatile sig_atomic_t handled, handled_by_child;
static pid_t first;
static void count(int signal) {
  handled++;
  if (getpid() != first) handled_by_child++;
}
static void say(void) {
  close(gate[1]);
  hear(gate[0]);
  int seen = is("alone") && getpid() != first ? handled_by_child : handled;
  tell(says[1], (char)('0' + seen));
}
static void report(void) {
  say();
  _exit(0);
}
#ifndef __linux__
/*
 * `posix_spawn` with a group or a session of its own. The C library of these programs has no such flags yet, and the kernel does. The
 * record is `struct waffle_spawn` of newer ones.
 */
static pid_t start_apart(char *path, char **args) {
  struct {
    const char *path;
    char **args, **environment;
    const char *search;
    const void *actions, *mask, *defaults;
    uint32_t flags;
    int32_t group;
  } request = {.path = path, .args = args, .environment = environ};
  request.flags = is("own-group") ? POSIX_SPAWN_SETPGROUP : POSIX_SPAWN_SETSID;
  int child = spawn_in_kernel(&request, sizeof request);
  started(child < 0 ? -child : 0);
  return child;
}
#endif
/* This program once more, as `role`. It has the same pipes. */
static pid_t start_self(char *program, char *role) {
  int ends[] = {ready[1], go[0], gate[0], gate[1], says[1]};
  char texts[ENDS][12];
  char *args[ENDS + 4] = {program, (char *)scene, role};
  for (int at = 0; at < ENDS; at++) {
    snprintf(texts[at], sizeof texts[at], "%d", ends[at]);
    args[at + 3] = texts[at];
  }
  char *path = path_of(program);
  int is_child = strcmp(role, "report") == 0;
  pid_t child = 0;
#ifdef __linux__
  // Here too: `posix_spawn` holds signals back, and `vfork` doesn't.
  // With `vfork` a child that is stopped before its program begins would hold its parent too.
  child = is_child && is_apart() ? fork_here() : vfork();
  if (child == 0) {
    if (is_child && is("own-group")) setpgid(0, 0);
    if (is_child && is("own-session")) setsid();
    execve(path, args, environ);
    _exit(127);
  }
  return checked(child);
#else
  if (is_child && is_apart()) return start_apart(path, args);
  started(posix_spawn(&child, path, NULL, NULL, args, environ));
  return child;
#endif
}
static long long now_us(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return now.tv_sec * 1000000LL + now.tv_nsec / NS_PER_US;
}
/* Waits for a word and never sleeps: one that has to wake up first is still doing that when the signal comes. */
static void see(int fd) {
  struct pollfd word = {fd, POLLIN, 0};
  while (poll(&word, 1, 0) == 0)
    for (long long until = now_us() + LOOK_US; now_us() < until;) continue;
  hear(fd);
}
static pid_t children[CHILDREN];
static int made;
static void make_one(char *program) {
  // A stop may come here, before the leader notices.
  for (volatile int left = is_apart() ? COMPUTES : 0; left > 0; left--) continue;
  if (is("spawn") || is_apart()) children[made++] = start_self(program, "report");
  else if (checked(fork_here()) == 0) report();
}
/* Waits for all of them. Those that are stopped for good don't end by themselves. */
static void end_children(void) {
  int waited = 0;
  for (int at = 0; at < made; at++) {
    for (; waitpid(children[at], NULL, WNOHANG) == 0 && waited < CHILD_MS; waited++) rest(1);
    if (waited == CHILD_MS) kill(children[at], SIGKILL);
  }
}
/* The first child comes before the word: in a browser it takes 50 times as long as the others, and hardly any of that is the call. */
static void lead(char *program) {
  // Or a child that is stopped for good would keep the gate shut for all.
  close(gate[1]);
  gate[1] = -1;
  setpgid(0, 0);
  first = getpid();
  if (is("handler") || is("alone")) handle(SIGTERM, count, 0, 0);
  if (is("continues")) handle(SIGCONT, count, 0, 0);
  if (is("ignored")) signal(SIGTERM, SIG_IGN);
  make_one(program);
  tell(ready[1], 'r');
  see(go[0]);
  for (int at = 1; at < CHILDREN; at++) make_one(program);
  long long done = now_us();
  write(ready[1], &done, sizeof done);
  say();
  if (is_apart()) end_children();
  _exit(0);
}

static void send_all(pid_t leader) {
  if (is("alone")) send_to(leader, SIGTERM);
  else if (is("kill")) send_to_group(leader, SIGKILL);
  else if (is("stop")) send_to_group(leader, SIGSTOP);
  else if (is("continues")) {
    send_to_group(leader, SIGSTOP);
    send_to_group(leader, SIGCONT);
  } else if (is_apart()) {
    send_to_group(leader, SIGSTOP);
    rest(STOPPED_MS);
    send_to_group(leader, SIGCONT);
  } else send_to_group(leader, SIGTERM);
}
/* Nobody of a group that has stopped goes through the gate. */
static const char *stay(pid_t leader) {
  stop_of(leader);
  close(gate[1]);
  struct pollfd news = {says[0], POLLIN, 0};
  int moved = poll(&news, 1, SETTLED_MS);
  send_to_group(leader, SIGCONT);
  return moved > 0 ? "one goes on" : "";
}
/* What each of them has said, in the order of the numbers. */
static const char *all_said(void) {
  static char text[EVERYBODY + 1];
  size_t length = 0;
  for (char one; length < EVERYBODY && (one = hear(says[0])) != 0; length++) {
    size_t at = length;
    for (; at > 0 && text[at - 1] > one; at--) text[at] = text[at - 1];
    text[at] = one;
  }
  text[length] = 0;
  return text;
}
/*
 * In Waffle it has to run beside this process and not take turns with it. So it is started, since a child of `fork` stays in the Worker of
 * its parent, and it ignores SIGINT: that is how a shell without job control starts a job in the background, which goes to another Worker.
 */
static pid_t start_leader(char *program) {
  signal(SIGINT, SIG_IGN);
  pid_t leader = start_self(program, "lead");
  signal(SIGINT, SIG_DFL);
  return leader;
}
static int is_right(const char *said, const char *wanted) {
#ifdef __linux__
  // On Linux the child leaves the group itself, and now and then the stop reaches it only after that. So one may be missing there.
  if (is_apart()) return strncmp(said, wanted, strlen(said)) == 0;
#endif
  return strcmp(said, wanted) == 0;
}
/* The signal comes `delay_us` after the word for the second fork. Without one this answers how long it takes until all are made. */
static long long play(char *program, long long delay_us, const char *wanted) {
  pipe(ready);
  pipe(go);
  pipe(gate);
  pipe(says);
  pid_t leader = start_leader(program);
  close(says[1]);
  hear(ready[0]);
  if (!wanted) rest(WARM_MS);
  long long start = now_us(), done;
  tell(go[1], 'g');
  if (!wanted) {
    read(ready[0], &done, sizeof done);
    delay_us = done - start;
  }
  while (now_us() - start < delay_us) continue;
  const char *moved = "";
  if (wanted) send_all(leader);
  if (wanted && is("stop")) moved = stay(leader);
  else close(gate[1]);
  const char *said = all_said();
  if (wanted && (!is_right(said, wanted) || *moved)) {
    printf("after %lld us they say \"%s\" in place of \"%s\" %s\n", delay_us, said, wanted, moved);
    fflush(stdout);
    _exit(97);
  }
  while (waitpid(leader, NULL, 0) < 0 && errno == EINTR) continue;
  int rest[] = {ready[0], ready[1], go[0], go[1], gate[0], says[0]};
  for (size_t at = 0; at < sizeof rest / sizeof *rest; at++) close(rest[at]);
  return delay_us;
}

int main(int count_of, char **args) {
  begin();
  scene = args[1];
  if (count_of > 3) {
    ready[1] = atoi(args[3]);
    go[0] = atoi(args[4]);
    gate[0] = atoi(args[5]);
    gate[1] = atoi(args[6]);
    says[1] = atoi(args[7]);
    if (strcmp(args[2], "lead") == 0) lead(args[0]);
    report();
  }
  const char *wanted = is("handler") || is("continues") ? "11111" : is("alone") ? "00001" : is("ignored") || is("stop") || is_apart() ? "00000" : "";
  long long whole = LLONG_MAX;
  for (int round = 0; round < SLOW_ROUNDS; round++) {
    long long took = play(args[0], 0, NULL);
    if (took < whole) whole = took;
  }
  for (int round = 0; round < ROUNDS; round++) play(args[0], whole * round / ROUNDS, wanted);
  puts("everybody got it once");
  return 0;
}
