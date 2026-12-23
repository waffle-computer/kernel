/*
 * The leader of a session has two threads and a terminal, and a job runs in the foreground. When the leader's first
 * thread ends nothing happens. When its last one ends, the job hears SIGHUP. With the argument `alone` it has one thread.
 */
#include "threads.h"
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <sys/ioctl.h>
#include <termios.h>

enum { LINE = 3, HOLD = 4, QUIET_MS = 100 };
static char *program;
/* The leader and the job share the line. */
static void report(char what) { tell(LINE, what); }
static char next_word(int line, int ms) { return comes(line, ms) ? hear(line) : 0; }
static void on_hup(int signal) { report('h'); }
static void on_cont(int signal) { report('c'); }

/* It puts itself in the foreground, because our C library has no POSIX_SPAWN_SETPGROUP. */
static void job(int terminal) {
  setpgid(0, 0);
  signal(SIGTTOU, SIG_IGN);
  tcsetpgrp(terminal, getpid());
  signal(SIGHUP, on_hup);
  signal(SIGCONT, on_cont);
  report('j');
  /* Until the program that watches closes its end. What is written there is for the leader. */
  struct pollfd end = {HOLD, 0, 0};
  while (poll(&end, 1, -1) <= 0) continue;
  _exit(0);
}
static pthread_t first;
static void *last_thread(void *arg) {
  pthread_join(first, NULL);
  report('f');
  hear(HOLD);
  _exit(0);
}
static void leader(char *terminal, int has_threads) {
  extern char **environ;
  setsid();
  int fd = open(terminal, O_RDWR);
  ioctl(fd, TIOCSCTTY, 0);
  char number[8];
  snprintf(number, sizeof number, "%d", fd);
  char *args[] = {program, "job", number, NULL};
  pid_t child;
  started(posix_spawn(&child, program, NULL, NULL, args, environ));
  /* The job has its handlers now. */
  hear(HOLD);
  if (!has_threads) {
    report('f');
    hear(HOLD);
    _exit(0);
  }
  first = pthread_self();
  pthread_t thread;
  pthread_create(&thread, NULL, last_thread, NULL);
  pthread_exit(NULL);
}

int main(int count, char **args) {
  begin();
  program = path_of(args[0]);
  if (count > 2 && strcmp(args[1], "leader") == 0) leader(args[2], strcmp(args[3], "alone") != 0);
  if (count > 2) job(atoi(args[2]));
  extern char **environ;
  int master = posix_openpt(O_RDWR | O_NOCTTY);
  grantpt(master);
  unlockpt(master);
  int line[2], hold[2];
  pipe(line);
  pipe(hold);
  fcntl(line[0], F_SETFD, FD_CLOEXEC);
  fcntl(hold[1], F_SETFD, FD_CLOEXEC);
  fcntl(master, F_SETFD, FD_CLOEXEC);
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, line[1], 13);
  posix_spawn_file_actions_adddup2(&actions, hold[0], 14);
  posix_spawn_file_actions_adddup2(&actions, 13, LINE);
  posix_spawn_file_actions_adddup2(&actions, 14, HOLD);
  posix_spawn_file_actions_addclose(&actions, 13);
  posix_spawn_file_actions_addclose(&actions, 14);
  char *next[] = {program, "leader", ptsname(master), count > 1 ? args[1] : "two", NULL};
  pid_t child;
  started(posix_spawn(&child, program, &actions, NULL, next, environ));
  close(line[1]);
  close(hold[0]);
  printf("the job is there: %d, ", next_word(line[0], PATIENCE_MS) == 'j');
  tell(hold[1], 'g');
  printf("the first thread is gone: %d\n", next_word(line[0], PATIENCE_MS) == 'f');
  printf("the job hears something: %d\n", comes(line[0], QUIET_MS));
  tell(hold[1], 'g');
  puts(news_of(child));
  printf("then it hears");
  int patience = PATIENCE_MS;
  for (char what; (what = next_word(line[0], patience)) != 0; patience = QUIET_MS) printf(" %c", what);
  puts("");
  close(hold[1]);
  printf("then it ends: %d\n", comes(line[0], PATIENCE_MS) && next_word(line[0], 0) == 0);
  return 0;
}
