// Asks the kernel for what went wrong in an earlier one. Prints what happens on Linux too, unless a comment says otherwise.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <pty.h>
#include <signal.h>
#include <spawn.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>
#include "../../../programs/handler-forks/break-stack.h"

extern char **environ;

static const char *why(int error) {
  static const struct { int number; const char *name; } names[] = {
    {0, "ok"}, {EACCES, "EACCES"}, {EAGAIN, "EAGAIN"}, {EBADF, "EBADF"}, {EINTR, "EINTR"}, {EIO, "EIO"}, {ELOOP, "ELOOP"}, {EMFILE, "EMFILE"}, {ENAMETOOLONG, "ENAMETOOLONG"},
    {ENOENT, "ENOENT"}, {ENOEXEC, "ENOEXEC"}, {ENOMEM, "ENOMEM"}, {ENOTDIR, "ENOTDIR"},
  };
  for (size_t i = 0; i < sizeof names / sizeof *names; i++) if (names[i].number == error) return names[i].name;
  return strerror(error);
}
static const char *said(int result) { return why(result < 0 ? errno : 0); }
static void nap(int ms) { nanosleep(&(struct timespec){ms / 1000, ms % 1000 * 1000000L}, NULL); }

// ---- Two who write to one terminal ----

// More than any terminal has room for.
#define LONG 200000
static int slave;
static char *text;
static int late_result;

static void *writes_long(void *none) {
  for (int done = 0; done < LONG;) {
    // On Linux one call writes everything. An answer below that would be right by POSIX, but then nobody could keep the order.
    ssize_t n = write(slave, text + done, LONG - done);
    if (n <= 0) break;
    done += n;
  }
  return NULL;
}
static void *writes_short(void *none) {
  late_result = write(slave, "b", 1) < 0 ? errno : 0;
  return NULL;
}
static int waiting_at(int master) {
  int waits = 0;
  ioctl(master, FIONREAD, &waits);
  return waits;
}
/** Until the long one has filled the terminal and can't go on. */
static void until_full(int master) {
  for (int before = -1, now = waiting_at(master); now == 0 || now != before; now = waiting_at(master)) {
    before = now;
    nap(30);
  }
}
static int beside(void *(*work)(void *), int in_thread, pthread_t *thread) {
  if (in_thread) return pthread_create(thread, NULL, work, NULL);
  int child = fork();
  if (child != 0) return child;
  work(NULL);
  _exit(late_result);
}
// Reads what both wrote, and says where the short one landed.
static int order(int in_threads, int nonblocking) {
  int master;
  struct termios raw = {0};
  cfmakeraw(&raw);
  if (openpty(&master, &slave, NULL, &raw, NULL) < 0) return printf("openpty: %s\n", said(-1)), 1;
  text = malloc(LONG);
  memset(text, 'a', LONG);
  pthread_t threads[2];
  int first = beside(writes_long, in_threads, &threads[0]);
  until_full(master);
  if (nonblocking) {
    // Another open file of the same terminal, so that the first one still waits.
    int own = open(ptsname(master), O_RDWR | O_NONBLOCK | O_NOCTTY);
    printf("without waiting: %s\n", said(write(own, "b", 1)));
    kill(first, SIGKILL);
    waitpid(first, NULL, 0);
    return 0;
  }
  int second = beside(writes_short, in_threads, &threads[1]);
  nap(50);
  static char got[4096];
  int at = -1, total = 0;
  while (total < LONG + 1) {
    ssize_t n = read(master, got, sizeof got);
    if (n <= 0) break;
    char *found = memchr(got, 'b', n);
    if (found) at = total + (found - got);
    total += n;
  }
  if (in_threads) for (int i = 0; i < 2; i++) pthread_join(threads[i], NULL);
  else for (int i = 0; i < 2; i++) wait(NULL);
  if (at == LONG) printf("%d bytes, the short one last\n", total);
  else printf("%d bytes, the short one after %d of the long one\n", total, at);
  return second < 0;
}
// The first one is killed while it waits. The second one must not wait for it.
static int order_killed(void) {
  int master;
  struct termios raw = {0};
  cfmakeraw(&raw);
  if (openpty(&master, &slave, NULL, &raw, NULL) < 0) return 1;
  text = malloc(LONG);
  memset(text, 'a', LONG);
  int first = beside(writes_long, 0, NULL);
  until_full(master);
  beside(writes_short, 0, NULL);
  kill(first, SIGKILL);
  waitpid(first, NULL, 0);
  static char got[4096];
  for (;;) {
    ssize_t n = read(master, got, sizeof got);
    if (n <= 0 || memchr(got, 'b', n)) break;
  }
  int status;
  wait(&status);
  printf("the second one wrote: %s\n", why(WEXITSTATUS(status)));
  return 0;
}

// ---- What each call says about a path ----

static int errors_of(const char *path) {
  struct stat about;
  char *argv[] = {"echo", "ran", NULL};
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  pid_t child;
  printf("stat %s, access %s, open %s, ", said(stat(path, &about)), said(access(path, X_OK)), said(open(path, O_RDONLY)));
  printf("spawn %s, ", why(posix_spawn(&child, path, &actions, NULL, argv, environ)));
  printf("chdir %s, ", said(chdir(path)));
  fflush(stdout);
  execv(path, argv);
  printf("exec %s\n", why(errno));
  return 0;
}
static int search(char **argv) {
  execvp(argv[0], argv);
  printf("execvp %s\n", why(errno));
  return 0;
}

// ---- Programs with threads that start others ----

static char **next;
static void *replaces(void *none) {
  // The first thread waits for this one meanwhile.
  nap(20);
  execv(next[0], next);
  printf("exec %s, and this thread goes on\n", why(errno));
  return NULL;
}
static int from_thread(char **argv) {
  next = argv;
  pthread_t thread;
  pthread_create(&thread, NULL, replaces, NULL);
  pthread_join(thread, NULL);
  return 3;
}
static int spawns(char **argv) {
  pid_t child;
  int status;
  int error = posix_spawn(&child, argv[0], NULL, NULL, argv, environ);
  if (error) return printf("posix_spawn %s\n", why(error)), 0;
  waitpid(child, &status, 0);
  printf("ended %d\n", WIFSIGNALED(status) ? 128 + WTERMSIG(status) : WEXITSTATUS(status));
  return 0;
}
// Every descriptor that the process may have is in use.
static void fill_table(void) {
  while (open("/dev/null", O_RDONLY) >= 0);
  if (errno != EMFILE) printf("the table is not full: %s\n", why(errno));
}
static void *closes(void *none) {
  for (;;) {
    for (int fd = 3; fd < 40; fd++) close(fd);
    // Whoever looks for a file by its number finds this one.
    for (int fd = 3; fd < 40; fd++) open("/usr/bin/echo", O_RDONLY);
  }
  return NULL;
}
static void close_all_the_time(void) {
  pthread_t thread;
  pthread_create(&thread, NULL, closes, NULL);
}
static int executes(char **argv) {
  execv(argv[0], argv);
  printf("exec %s\n", why(errno));
  return 1;
}
static int spin(void) {
  for (volatile unsigned i = 0;; i++);
}
static int syncs(const char *path) {
  int fd = open(path, O_CREAT | O_WRONLY, 0644);
  write(fd, "saved\n", 6);
  printf("fsync %s\n", said(fsync(fd)));
  return 0;
}

// ---- A directory whose descriptor another thread gives away ----

struct opening {
  int directory, fd, error;
  char name[16];
};
static void *opens(void *argument) {
  struct opening *opening = argument;
  opening->fd = openat(opening->directory, opening->name, O_RDONLY);
  opening->error = errno;
  return NULL;
}
// Names `slow0` and up take a while to be found in `first`. A nap that was too short for the thread to begin is made longer.
static int openat_swapped(const char *first, const char *second) {
  char text[64] = "";
  for (int i = 0, ms = 50; i < 3 && strcmp(text, "loaded\n"); i++, ms *= 4) {
    struct opening opening = {open(first, O_RDONLY | O_DIRECTORY)};
    int other = open(second, O_RDONLY | O_DIRECTORY);
    pthread_t thread;
    snprintf(opening.name, sizeof opening.name, "slow%d", i);
    pthread_create(&thread, NULL, opens, &opening);
    nap(ms);
    dup2(other, opening.directory);
    pthread_join(thread, NULL);
    memset(text, 0, sizeof text);
    if (opening.fd < 0) snprintf(text, sizeof text, "openat %s\n", why(opening.error));
    else read(opening.fd, text, sizeof text - 1);
    close(opening.fd);
    close(opening.directory);
    close(other);
  }
  fputs(text, stdout);
  return 0;
}

// ---- A fork while another thread goes on ----

static atomic_int steps;
static void *counts(void *none) {
  for (;; steps++) nap(1);
}
static void until_it_counts(void) {
  for (int before = steps; steps == before;) nap(1);
}
static int fork_beside(void) {
  pthread_t thread;
  pthread_create(&thread, NULL, counts, NULL);
  until_it_counts();
  int child = fork();
  if (child == 0) _exit(0);
  const char *result = said(child);
  until_it_counts();
  printf("fork %s, and the other thread goes on\n", result);
  return 0;
}

// ---- A fork that nobody can go on with, beside others ----

enum { LINES = 20, LINE_MS = 100 };

static void says_lines(int to) {
  for (int i = 0; i < LINES; i++) {
    nap(LINE_MS);
    write(to, "\n", 1);
  }
}
static int hears_lines(int from) {
  int lines = 0;
  for (char byte; read(from, &byte, 1) == 1;) lines++;
  printf("heard %d lines\n", lines);
  return 0;
}
// With two Workers. What is forked while `busy` computes in the first goes on in the second. So the last child comes there
// beside the one that listens, and nobody can go on with it.
static int fork_broken(void) {
  int lines[2];
  pipe(lines);
  pid_t busy = fork();
  if (busy == 0) {
    nap(LINE_MS);
    spin();
  }
  if (fork() == 0) {
    close(lines[0]);
    says_lines(lines[1]);
    kill(busy, SIGKILL);
    _exit(0);
  }
  close(lines[1]);
  nap(3 * LINE_MS);
  if (fork() == 0) return hears_lines(lines[0]);
  nap(3 * LINE_MS);
  break_saved_stack();
  fork();
  return 0;
}

int main(int argc, char **argv) {
  const char *name = argc > 1 ? argv[1] : "";
  // These two are followed by another case.
  if (!strcmp(name, "full")) return fill_table(), main(argc - 1, argv + 1);
  if (!strcmp(name, "closing")) return close_all_the_time(), main(argc - 1, argv + 1);
  if (!strcmp(name, "exec")) return executes(argv + 2);
  if (!strcmp(name, "order")) return order(argc > 2 && !strcmp(argv[2], "threads"), 0);
  if (!strcmp(name, "order-nonblocking")) return order(0, 1);
  if (!strcmp(name, "order-killed")) return order_killed();
  if (!strcmp(name, "nap")) return nap(atoi(argv[2])), 0;
  if (!strcmp(name, "spin")) return spin();
  if (!strcmp(name, "sync")) return syncs(argv[2]);
  if (!strcmp(name, "errors")) return errors_of(argv[2]);
  if (!strcmp(name, "openat")) return openat_swapped(argv[2], argv[3]);
  if (!strcmp(name, "search")) return search(argv + 2);
  if (!strcmp(name, "fork-beside")) return fork_beside();
  if (!strcmp(name, "fork-broken")) return fork_broken();
  if (!strcmp(name, "from-thread")) return from_thread(argv + 2);
  if (!strcmp(name, "spawn")) return spawns(argv + 2);
  if (!strcmp(name, "link")) return printf("link %s\n", said(symlink(argv[2], argv[3]))), 0;
  fprintf(stderr, "no case %s\n", name);
  return 2;
}
