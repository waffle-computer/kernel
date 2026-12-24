/* A process with several threads starts another program in its place: from its first thread, or from another one. */
#include "common.h"
#include <dirent.h>
#include <pthread.h>
#include <signal.h>

extern char **environ;
static char SELF[] = "/tests/threads/replace";
enum { SLEEPERS = 3, STATUS = 42 };
static char process[24];
static char *next[] = {SELF, "after", process, NULL};
static atomic_int ready;

static void *replaces(void *arg) {
  execve(SELF, next, environ);
  give_up("exec");
  return NULL;
}
static void *sleeps_long(void *arg) {
  ready++;
  rest(PATIENCE_MS);
  puts("an old thread woke up");
  return NULL;
}
static void *sleeps_often(void *arg) {
  for (ready++;;) usleep(1);
  return NULL;
}
static void *writes_often(void *arg) {
  int fd = must(open("counter", O_RDWR | O_CREAT, 0600), "open");
  for (int count = 0;; count++) {
    must(pwrite(fd, &count, sizeof count, 0), "pwrite");
    if (count == 1) ready++;
  }
  return NULL;
}
static int counter(void) {
  int fd = must(open("counter", O_RDONLY), "open"), count = -1;
  must(pread(fd, &count, sizeof count, 0), "pread");
  close(fd);
  return count;
}
static void after(char **args) {
  printf("the same process: %d", atoi(args[2]) == getpid());
  if (access("counter", F_OK) == 0) {
    int before = counter();
    rest(AT_REST_MS);
    printf(", the old threads are gone: %d", before == counter());
  }
  puts("");
  exit(STATUS);
}
/* The numbers of the threads that this process has, and whether one is that of the process. */
static void tell_numbers(void) {
  DIR *folder = opendir("/proc/self/task");
  if (folder == NULL) give_up("/proc/self/task");
  int count = 0, has_own = 0;
  for (struct dirent *entry; (entry = readdir(folder)) != NULL;) {
    if (entry->d_name[0] == '.') continue;
    count++;
    has_own += atoi(entry->d_name) == getpid();
  }
  closedir(folder);
  printf("threads in /proc: %d, the first among them: %d\n", count, has_own);
}
static void after_numbers(void) {
  tell_numbers();
  start(sleeps_long, NULL);
  until(&ready, 1);
  tell_numbers();
  exit(0);
}
/* It has the terminal still, and reads a line from it. */
static void after_on_terminal(void) {
  char line[32] = {0};
  printf("a terminal: %d, in front: %d\n", isatty(0), tcgetpgrp(0) == getpgrp());
  puts("say it");
  if (read(0, line, sizeof line - 1) < 0) give_up("read");
  printf("heard %s", line);
}

/*
 * The first thread is in a handler that waits when another one replaces it. The next program gets the next signal once,
 * by its own handler.
 */
static int line[2];
static atomic_int handled;
static void waits_in_handler(int signal) {
  tell(3, 'h');
  for (;;) pause();
}
static void counts(int signal) { handled++; }
static void *replaces_when_told(void *arg) {
  if (hear(4) == 'g') replaces(NULL);
  return NULL;
}
static void after_handler(void) {
  signal(SIGUSR1, counts);
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGUSR1);
  sigprocmask(SIG_UNBLOCK, &set, NULL);
  tell(3, 'n');
  until(&handled, 1);
  rest(AT_REST_MS);
  printf("the new program's handler ran: %d\n", (int)handled);
}
static void in_handler(void) {
  int down[2];
  must(pipe(line), "pipe");
  must(pipe(down), "pipe");
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    int out = must(fcntl(line[1], F_DUPFD, 10), "fcntl"), in = must(fcntl(down[0], F_DUPFD, 10), "fcntl");
    must(dup2(out, 3), "dup2");
    must(dup2(in, 4), "dup2");
    next[1] = "after-handler";
    sigset_t set, old;
    sigemptyset(&set);
    sigaddset(&set, SIGUSR1);
    pthread_sigmask(SIG_BLOCK, &set, &old);
    start(replaces_when_told, NULL);
    signal(SIGUSR1, waits_in_handler);
    pthread_sigmask(SIG_SETMASK, &old, NULL);
    tell(3, 'b');
    for (;;) pause();
  }
  hear(line[0]);
  send_to(child, SIGUSR1);
  printf("the old handler: %c, ", hear(line[0]));
  tell(down[1], 'g');
  printf("the new program: %c\n", hear(line[0]));
  send_to(child, SIGUSR1);
  puts(end_of(child));
}

/* What the threads do that nobody asked. */
static const struct {
  const char *scene;
  void *(*work)(void *);
  int count;
} besides[] = {
    {"sleeps", sleeps_long, 1}, {"three", sleeps_long, SLEEPERS}, {"often", sleeps_often, 1},
    {"writes", writes_often, 1}, {"terminal", sleeps_long, 1}, {"numbers", sleeps_long, SLEEPERS},
};

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "after") == 0) after(args);
  if (strcmp(scene, "after-numbers") == 0) after_numbers();
  if (strcmp(scene, "after-terminal") == 0) return after_on_terminal(), 0;
  if (strcmp(scene, "after-handler") == 0) return after_handler(), 0;
  if (strcmp(scene, "handler") == 0) return in_handler(), 0;
  snprintf(process, sizeof process, "%d", getpid());
  if (strcmp(scene, "terminal") == 0) next[1] = "after-terminal";
  if (strcmp(scene, "numbers") == 0) next[1] = "after-numbers";
  int threads = 0;
  for (size_t at = 0; at < sizeof besides / sizeof *besides; at++)
    if (strcmp(scene, besides[at].scene) == 0)
      for (; threads < besides[at].count; threads++) start(besides[at].work, NULL);
  until(&ready, threads);
  if (strcmp(scene, "numbers") == 0) tell_numbers();
  if (strcmp(args[2], "first") == 0) replaces(NULL);
  start(replaces, NULL);
  sleeps_long(NULL);
  return 1;
}
