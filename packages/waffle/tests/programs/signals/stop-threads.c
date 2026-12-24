/*
 * A stop holds every thread, also one that waits in memory or for its turn, and also when the first thread has ended. The
 * same for a program with one thread that never waits.
 */
#include "threads.h"
#include <pthread.h>
#include <signal.h>
#include <spawn.h>

enum { LINE = 3, THREADS = 3, QUIET_MS = 100, MANY = 100, BEGINNINGS = 30 };
static char *program;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static int is_awake;
static atomic_int is_waiting, wakes;

static void *write_often(void *arg) {
  for (;;) {
    tell(LINE, 'a' + (int)(intptr_t)arg);
    usleep(500);
  }
}
/* `leaves`: the first thread ends, and the others go on. */
static void writers(int leaves) {
  pthread_t thread;
  for (intptr_t at = 0; at < THREADS; at++) pthread_create(&thread, NULL, write_often, (void *)at);
  if (leaves) pthread_exit(NULL);
  for (;;) pause();
}
/* The first thread writes while the others begin. */
static void *write_locked(void *arg) {
  for (int at = 1;; at++) {
    pthread_mutex_lock(&lock);
    if (at % 50 == 0) tell(LINE, 'a' + (int)(intptr_t)arg);
    pthread_mutex_unlock(&lock);
    if (at % 200 == 0) usleep(100);
  }
}
static void lockers(void) {
  pthread_t thread;
  for (intptr_t at = 1; at < THREADS; at++) pthread_create(&thread, NULL, write_locked, (void *)at);
  write_locked(NULL);
}
/* One thread that never waits. It gives up its turn in the middle of its calls. */
static void caller(void) {
  struct timespec time;
  for (int at = 0;; at++) {
    getppid();
    clock_gettime(CLOCK_REALTIME, &time);
    tell(LINE, 'a' + at % THREADS);
  }
}
static void *wait_in_memory(void *arg) {
  pthread_mutex_lock(&lock);
  is_waiting = 1;
  while (!is_awake) {
    pthread_cond_wait(&changed, &lock);
    wakes++;
  }
  pthread_mutex_unlock(&lock);
  return NULL;
}
static void waiter(void) {
  pthread_t thread;
  pthread_create(&thread, NULL, wait_in_memory, NULL);
  while (!is_waiting) usleep(500);
  pthread_mutex_lock(&lock);
  pthread_mutex_unlock(&lock);
  tell(LINE, 'r');
  raise(SIGSTOP);
  /* It goes on here. The wake comes without another change of the memory than its own. */
  usleep(5000);
  pthread_mutex_lock(&lock);
  is_awake = 1;
  pthread_cond_signal(&changed);
  pthread_mutex_unlock(&lock);
  pthread_join(thread, NULL);
  printf("the wait ended after a stop: %d\n", wakes > 0);
}

static pid_t start(char *scene, int *line) {
  extern char **environ;
  int ends[2];
  pipe(ends);
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, ends[1], LINE);
  char *args[] = {program, scene, NULL};
  pid_t child;
  started(posix_spawn(&child, program, &actions, NULL, args, environ));
  close(ends[1]);
  *line = ends[0];
  return child;
}
static int hears_all(int line) {
  enum { ALL = (1 << THREADS) - 1, MOST = 100000 };
  int heard = 0;
  for (int at = 0; at < MOST && heard != ALL; at++) {
    char what = hear(line);
    if (what == 0) return 0;
    heard |= 1 << (what - 'a');
  }
  return heard == ALL;
}
/* Its parent hears of a stop when the last thread has stopped, so nothing is still on its way then. */
static int late_ones(pid_t child, int line) {
  int late = 0;
  for (int round = 0; round < MANY; round++) {
    send_to(child, SIGSTOP);
    stop_of(child);
    while (comes(line, 0)) hear(line);
    late += comes(line, 2);
    send_to(child, SIGCONT);
    hears_all(line);
  }
  return late;
}
static void while_they_begin(void) {
  int late = 0;
  for (int round = 0; round < BEGINNINGS; round++) {
    int line;
    pid_t child = start("lockers", &line);
    hear(line);
    send_to(child, SIGSTOP);
    stop_of(child);
    while (comes(line, 0)) hear(line);
    late += comes(line, 10);
    send_to(child, SIGKILL);
    news_of(child);
    close(line);
  }
  printf("stopped while its threads begin: late in %d of %d programs\n", late, BEGINNINGS);
}
static void all_of_them(char *scene) {
  int line;
  pid_t child = start(scene, &line);
  printf("%s: all write %d, ", scene, hears_all(line));
  for (int round = 0; round < 2; round++) {
    send_to(child, SIGSTOP);
    printf("%s, ", stop_of(child));
    while (comes(line, 0)) hear(line);
    printf("something comes %d, ", comes(line, QUIET_MS));
    send_to(child, SIGCONT);
    printf("all write again %d, ", hears_all(line));
  }
  printf("late in %d of %d stops, ", late_ones(child, line), MANY);
  send_to(child, SIGSTOP);
  stop_of(child);
  send_to(child, SIGKILL);
  puts(news_of(child));
  close(line);
}

int main(int count, char **args) {
  begin();
  /* What it says before it hangs is worth knowing. */
  setvbuf(stdout, NULL, _IONBF, 0);
  program = path_of(args[0]);
  if (count > 1) {
    if (strcmp(args[1], "threads") == 0) writers(0);
    if (strcmp(args[1], "without-the-first") == 0) writers(1);
    if (strcmp(args[1], "lockers") == 0) lockers();
    if (strcmp(args[1], "caller") == 0) caller();
    waiter();
    return 0;
  }
  all_of_them("threads");
  all_of_them("without-the-first");
  all_of_them("caller");
  while_they_begin();
  int line;
  pid_t child = start("waiter", &line);
  hear(line);
  printf("%s, ", stop_of(child));
  stays_stopped(child, 20);
  send_to(child, SIGCONT);
  const char *end = news_of(child);
  puts(end);
  return 0;
}
