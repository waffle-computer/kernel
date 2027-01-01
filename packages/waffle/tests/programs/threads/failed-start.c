/* One thread waits for any child while another one starts the only child, and that can't start. */
#include "common.h"
#include <pthread.h>
#include <signal.h>
#include <spawn.h>

extern char **environ;
static atomic_int start_error, is_started, wait_error, is_over;

/* It waits in the first of these until somebody writes to the FIFO, and fails in the second one. */
static void *starts(void *arg) {
  char *const args[] = {"nobody", NULL};
  posix_spawn_file_actions_t actions;
  pid_t child;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addopen(&actions, 7, "fifo", O_RDONLY, 0);
  posix_spawn_file_actions_addopen(&actions, 8, "nowhere/file", O_RDONLY, 0);
  start_error = posix_spawn(&child, "/nowhere/program", &actions, NULL, args, environ);
  posix_spawn_file_actions_destroy(&actions);
  is_started = 1;
  return arg;
}
static void *waits_for_any(void *arg) {
  siginfo_t info;
  int result;
  while ((result = waitid(P_ALL, 0, &info, WEXITED)) != 0 && errno == EINTR) continue;
  wait_error = result == 0 ? 0 : errno;
  is_over = 1;
  return arg;
}
static int has_child(void) {
  siginfo_t info;
  return waitid(P_ALL, 0, &info, WEXITED | WNOHANG | WNOWAIT) == 0;
}

int main(void) {
  begin();
  if (mkfifo("fifo", 0600) != 0) give_up("mkfifo");
  const pthread_t starter = start(starts, NULL);
  const int64_t end = now_ms() + PATIENCE_MS;
  while (!has_child() && !is_started && now_ms() < end) rest(1);
  if (!has_child()) {
    printf("no child waits, the start is over: %d, %s\n", is_started, error_name(start_error));
    return 1;
  }
  puts("a child is on its way");
  const pthread_t waiter = start(waits_for_any, NULL);
  rest(AT_REST_MS);
  printf("it waits: %d\n", !is_over);
  const int writer = open("fifo", O_WRONLY);
  until(&is_started, 1);
  printf("the start: %s\n", error_name(start_error));
  until(&is_over, 1);
  /* On Linux it can be faster than the thread that started the child, and then it gets that one. */
  printf("the wait is over: %d\n", wait_error == 0 || wait_error == ECHILD);
  pthread_join(starter, NULL);
  pthread_join(waiter, NULL);
  close(writer);
  return 0;
}
