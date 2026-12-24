/*
 * A program that is killed, or that another of its threads replaces, runs no handler afterwards. The program makes
 * calls all the time, and each handler writes a byte to the pipe at descriptor 3.
 */
#include "threads.h"
#include <pthread.h>
#include <signal.h>
#include <spawn.h>

enum { LINE = 3, ROUNDS = 20 };
static char *program;
static atomic_int is_calling;
static void handler(int signal) { tell(LINE, 'h'); }

/* Calls that ask the kernel about processes, and are refused. */
static void *call(void *arg) {
  char *args[] = {"nothing", NULL};
  pid_t child;
  for (;;) {
    posix_spawn(&child, "/work/nothing", NULL, NULL, args, args + 1);
    waitpid(999999, NULL, WNOHANG);
    getpgid(999999);
    is_calling = 1;
  }
}
static void work(int threads, int replaces) {
  signal(SIGWINCH, handler);
  pthread_t thread;
  for (int at = 0; at < threads; at++) pthread_create(&thread, NULL, call, NULL);
  if (!replaces) {
    tell(LINE, 'r');
    call(NULL);
  }
  while (!is_calling) sched_yield();
  tell(LINE, 'r');
  char *args[] = {program, "after", NULL};
  extern char **environ;
  usleep(2000);
  execve(program, args, environ);
}
/* The new program says that it is there, and then nothing comes from the old one. */
static void after(void) {
  tell(LINE, 'n');
  usleep(20000);
}

/* Sends while the old program becomes the new one, which ignores the signal. */
static int has_old_handler(pid_t child, int line) {
  int is_new = 0, late = 0;
  for (;;) {
    send_to(child, SIGWINCH);
    if (!comes(line, 0)) continue;
    char what = hear(line);
    if (what == 0) return late || !is_new;
    if (is_new) late = 1;
    if (what == 'n') is_new = 1;
  }
}

static int is_late(char *scene) {
  int line[2];
  extern char **environ;
  pipe(line);
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, line[1], LINE);
  char *args[] = {program, scene, NULL};
  pid_t child;
  started(posix_spawn(&child, program, &actions, NULL, args, environ));
  posix_spawn_file_actions_destroy(&actions);
  close(line[1]);
  if (hear(line[0]) != 'r') give_up("the program doesn't begin");
  int late = 0;
  if (strcmp(scene, "replaced") != 0) {
    /* Nothing was sent before the end, so a handler that runs is wrong. */
    send_to(child, SIGKILL);
    for (int at = 0; at < 20; at++) send_to(child, SIGWINCH);
    waitpid(child, NULL, 0);
    late = hear(line[0]) != 0;
  } else {
    late = has_old_handler(child, line[0]);
    waitpid(child, NULL, 0);
  }
  close(line[0]);
  return late;
}

int main(int count, char **args) {
  begin();
  program = path_of(args[0]);
  if (count > 1) {
    if (strcmp(args[1], "after") == 0) after();
    if (strcmp(args[1], "killed") == 0) work(0, 0);
    if (strcmp(args[1], "killed-threads") == 0) work(2, 0);
    if (strcmp(args[1], "replaced") == 0) work(1, 1);
    return 0;
  }
  char *const scenes[] = {"killed", "killed-threads", "replaced"};
  for (int at = 0; at < 3; at++) {
    int late = 0;
    for (int round = 0; round < ROUNDS; round++) late += is_late(scenes[at]);
    printf("%s: late in %d of %d\n", scenes[at], late, ROUNDS);
  }
  return 0;
}
