#define _GNU_SOURCE
#include "fixture.h"
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>
#include <time.h>

// Nothing here installs a handler or calls pthread_sigmask. Only the mask of ppoll, for one wait,
// gives a thread a mask that main does not have.
enum { attempts = 12, ready_fd = 3 };
static pthread_t main_id;

static void *waits(void *arg) {
  join(main_id);
  sigset_t set;
  REQUIRE(!sigemptyset(&set) && !sigaddset(&set, SIGTERM));
  REQUIRE(write(ready_fd, "x", 1) == 1);
  ppoll(NULL, 0, NULL, &set);
  return arg;
}

// Nothing tells another process that the worker is already waiting. A SIGTERM that comes too early
// ends the process here and on Linux, so each attempt waits twice as long first. SIGUSR1 can end
// the process only if SIGTERM stayed pending.
static int ended_by(char *program, long delay_ms) {
  char *args[] = {program, "child", NULL};
  char *env[] = {NULL};
  posix_spawn_file_actions_t actions;
  int ready[2], status;
  pid_t child;
  char c;
  REQUIRE(!pipe(ready) && !posix_spawn_file_actions_init(&actions));
  REQUIRE(!posix_spawn_file_actions_adddup2(&actions, ready[1], ready_fd));
  REQUIRE(!posix_spawn(&child, program, &actions, NULL, args, env));
  REQUIRE(!close(ready[1]) && read(ready[0], &c, 1) == 1 && !close(ready[0]));
  REQUIRE(!posix_spawn_file_actions_destroy(&actions));
  struct timespec delay = {delay_ms / 1000, delay_ms % 1000 * 1000000};
  REQUIRE(!nanosleep(&delay, NULL));
  REQUIRE(!kill(child, SIGTERM) && !kill(child, SIGUSR1));
  REQUIRE(waitpid(child, &status, 0) == child && WIFSIGNALED(status));
  return WTERMSIG(status);
}

int main(int argc, char **argv) {
  REQUIRE(argc == 2);
  if (!strcmp(argv[1], "child")) {
    main_id = pthread_self();
    start(waits, NULL);
    pthread_exit(NULL);
  }
  int signal = SIGTERM;
  for (int i = 0; i < attempts && signal == SIGTERM; ++i) signal = ended_by(argv[0], 1L << i);
  say("SIGTERM stayed pending: %d\n", signal == SIGUSR1);
  return 0;
}
