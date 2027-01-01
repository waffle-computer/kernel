/* What a child finds that begins in a function of its own, what it can do before `exec`, and how it ends. */
#include "common.h"
#include <pthread.h>
#include <signal.h>

enum { OLD = 7, NEW = 8, FILLING = 900 << 10, TURNS = 50000000 };
#define SELF "/tests/fork-calls/child"
static _Thread_local int own;
static int data;
struct seen {
  int *heap;
  volatile unsigned char *stack;
  pid_t parent;
};

static int all_are(struct seen *seen, int wanted) {
  int right = *seen->heap == wanted && own == wanted && data == wanted;
  for (int at = 0; at < FILLING; at += 1024) right &= seen->stack[at] == wanted;
  return right;
}
static void set_all(struct seen *seen, int value) {
  *seen->heap = own = data = value;
  for (int at = 0; at < FILLING; at++) seen->stack[at] = (unsigned char)value;
}
static int looks(void *given) {
  static char text[TEXT];
  struct seen *seen = given;
  int right = all_are(seen, OLD);
  read_path("/proc/self/status", text, sizeof text);
  dprintf(1, "the child finds what its parent had: %d, is its child: %d, threads: %s\n", right, getppid() == seen->parent,
          field_of(text, "Threads:\t"));
  set_all(seen, NEW);
  return all_are(seen, NEW) ? OLD : FAULT;
}
/* Most of the stack is in use, and the child sees all of it. */
static void *copies(void *unused) {
  (void)unused;
  volatile unsigned char stack[FILLING];
  int heap;
  struct seen seen = {&heap, stack, getpid()};
  set_all(&seen, OLD);
  pid_t child = child_of(looks, &seen);
  printf("the child %s", end_of(child));
  printf(", and its parent has what it had: %d\n", all_are(&seen, OLD));
  return NULL;
}
static void copy(char **args) {
  (void)args;
  copies(NULL);
}
static void copy_in_thread(char **args) {
  (void)args;
  pthread_attr_t large;
  pthread_attr_init(&large);
  pthread_attr_setstacksize(&large, FILLING + (128 << 10));
  pthread_t thread;
  errno = pthread_create(&thread, &large, copies, NULL);
  if (errno != 0) give_up("pthread_create");
  pthread_join(thread, NULL);
}

static void says(char **args) {
  static char here[64];
  must((long)(getcwd(here, sizeof here) != NULL) - 1, "getcwd");
  printf("%s: leads its session: %d, its group: %d, in %s\n", args[0], getsid(0) == getpid(), getpgrp() == getpid(), here);
}
static int goes_on_as(int *line, const char *name) {
  must(dup2(line[1], 1), "dup2");
  must(chdir("/tmp"), "chdir");
  execl(SELF, "child", "says", name, NULL);
  return FAULT;
}
static int new_session(void *line) {
  must(setsid(), "setsid");
  return goes_on_as(line, "setsid");
}
static int new_group(void *line) {
  must(setpgid(0, 0), "setpgid");
  return goes_on_as(line, "setpgid");
}
static void execs(char **args) {
  static char text[TEXT];
  (void)args;
  int (*const ways[])(void *) = {new_session, new_group};
  for (int way = 0; way < 2; way++) {
    int line[2];
    two_ends(line);
    pid_t child = child_of(ways[way], line);
    close(line[1]);
    must(read_all(line[0], text, sizeof text), "read");
    close(line[0]);
    printf("%s%s\n", text, end_of(child));
  }
  printf("the parent is still in %s\n", getcwd(text, sizeof text));
}
/* As Rust tells the parent what failed. */
static int cannot(void *line) {
  execl("/work/nothing", "nothing", NULL);
  tell(((int *)line)[1], (char)errno);
  return 127;
}
static void exec_fails(char **args) {
  (void)args;
  int line[2];
  two_ends(line);
  pid_t child = child_of(cannot, line);
  close(line[1]);
  printf("exec: %s, ", error_name(hear(line[0])));
  printf("%s\n", end_of(child));
}

static int returns(void *value) { return *(int *)value; }
static int exits(void *value) { _exit(*(int *)value); }
static int computing(void *value) {
  for (volatile int turn = 0; turn < TURNS; turn++) continue;
  return *(int *)value;
}
static int waits(void *unused) {
  (void)unused;
  for (;;) pause();
}
static int kills_itself(void *unused) {
  (void)unused;
  kill(getpid(), SIGTERM);
  return FAULT;
}
static int traps(void *unused) {
  (void)unused;
  __builtin_trap();
}
static void ends(char **args) {
  (void)args;
  int values[] = {3, 4, 5};
  printf("returns: %s\n", end_of(child_of(returns, &values[0])));
  printf("_exit: %s\n", end_of(child_of(exits, &values[1])));
  printf("computes: %s\n", end_of(child_of(computing, &values[2])));
  printf("kills itself: %s\n", end_of(child_of(kills_itself, NULL)));
  pid_t child = child_of(waits, NULL);
  must(send_to(child, SIGKILL), "kill");
  printf("is killed: %s\n", end_of(child));
  int status;
  printf("another child: %s\n", answer(waitpid(-1, &status, 0)));
}
static void trap(char **args) {
  (void)args;
  no_core();
  printf("traps: %s\n", end_of(child_of(traps, NULL)));
}

static int in_handler;
static void on_signal(int signal) {
  int value = signal;
  pid_t child = fork_call(returns, &value);
  in_handler = child < 0 ? errno : 0;
  if (child > 0) end_of(child);
}
static void handler(char **args) {
  (void)args;
  int value = 6;
  signal(SIGUSR1, on_signal);
  raise(SIGUSR1);
  printf("in a handler: %s, ", error_name(in_handler));
  printf("after it: %s\n", end_of(child_of(returns, &value)));
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"copy", copy},
                                     {"copy-in-thread", copy_in_thread},
                                     {"says", says},
                                     {"execs", execs},
                                     {"exec-fails", exec_fails},
                                     {"ends", ends},
                                     {"trap", trap},
                                     {"handler", handler},
                                     {0}},
              args);
}
