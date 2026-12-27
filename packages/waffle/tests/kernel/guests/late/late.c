// Calls with a path, for files that come late and for several file systems. Usage: late WHAT [ARGS]...
// Several can follow each other with `--` in between.
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

static int result(int failed) {
  if (!failed) return 0;
  printf("%s\n", strerror(errno));
  return 1;
}
static void nap(int ms) {
  struct timespec rest = {ms / 1000, (ms % 1000) * 1000000L};
  while (nanosleep(&rest, &rest) && errno == EINTR) {}
}
static int show(const char *path) {
  struct stat st;
  if (stat(path, &st)) return result(1);
  printf("%lld %o %d\n", (long long)st.st_size, st.st_mode, (int)st.st_nlink);
  return 0;
}
static int copy_out(int fd) {
  char part[4096];
  for (ssize_t n; (n = read(fd, part, sizeof part)) > 0;) fwrite(part, 1, n, stdout);
  return close(fd);
}
// A child whose input is opened by posix_spawn itself, after a file that it makes with O_EXCL.
static int spawns(const char *program, const char *once, const char *input) {
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addopen(&actions, 7, once, O_CREAT | O_EXCL | O_WRONLY, 0600);
  posix_spawn_file_actions_addopen(&actions, 0, input, O_RDONLY, 0);
  char *argv[] = {(char *)program, 0};
  pid_t child;
  errno = posix_spawn(&child, program, &actions, 0, argv, environ);
  if (errno) return result(1);
  int status;
  waitpid(child, &status, 0);
  printf("ended %d\n", WEXITSTATUS(status));
  return 0;
}
static volatile sig_atomic_t rang;
static int heard[2];
static void ring(int signal) {
  (void)signal;
  rang++;
  if (write(heard[1], "", 1) != 1) _exit(1);
}
// Somebody sends a signal that is handled, while `open` waits for `path`. The page answers for the name `begun` once it has been
// asked for `path`. With `now`, `open` has to go on after the handler, and `path` comes when somebody looks for that name.
static int rings(const char *path, const char *begun, const char *now) {
  struct sigaction action = {.sa_handler = ring, .sa_flags = now ? SA_RESTART : 0};
  // Of these two, only SIGINT can end a wait for the page.
  int signal = now ? SIGUSR1 : SIGINT;
  sigaction(signal, &action, 0);
  if (pipe(heard)) return result(1);
  pid_t parent = getpid();
  pid_t child = fork();
  if (!child) {
    char byte;
    access(begun, F_OK);
    kill(parent, signal);
    if (now && read(heard[0], &byte, 1) == 1) access(now, F_OK);
    _exit(0);
  }
  int fd = open(path, O_RDONLY);
  printf("%d ", (int)rang);
  if (fd < 0) result(1);
  else copy_out(fd);
  while (waitpid(child, 0, 0) < 0) {}
  return 0;
}
static int names(const char *path) {
  DIR *dir = opendir(path);
  if (!dir) return result(1);
  for (struct dirent *entry; (entry = readdir(dir));)
    if (strcmp(entry->d_name, ".") && strcmp(entry->d_name, "..")) printf("%s %d\n", entry->d_name, entry->d_type);
  closedir(dir);
  return 0;
}
// Whether two names are on the same file system, and are the same file.
static int same(const char *a, const char *b) {
  struct stat one, two;
  if (stat(a, &one) || stat(b, &two)) return result(1);
  printf("%s %s\n", one.st_dev == two.st_dev ? "one system" : "two systems", one.st_dev == two.st_dev && one.st_ino == two.st_ino ? "same" : "other");
  return 0;
}
static int where(const char *path) {
  char name[4096];
  if (chdir(path) || !getcwd(name, sizeof name)) return result(1);
  puts(name);
  return 0;
}
static int target(const char *path) {
  char name[4096];
  ssize_t n = readlink(path, name, sizeof name);
  if (n < 0) return result(1);
  printf("%.*s\n", (int)n, name);
  return 0;
}

static double now_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return now.tv_sec * 1e3 + now.tv_nsec / 1e6;
}
// What an editor or a build does with small files of its own, for `ms`, or until `stop` exists: how often, how long the
// slowest call of each kind took, and what was wrong.
static int busy(const char *dir, int ms, const char *stop) {
  enum { CREATE, WRITE, CLOSE, STAT, RENAME, OPEN, READ, LIST, REMOVE, KINDS };
  static const char *const kinds[] = {"create", "write", "close", "stat", "rename", "open", "read", "list", "remove"};
  double most[KINDS] = {0}, end = now_ms() + ms;
  long turns = 0, wrong = 0, over[3] = {0};
  char a[600], b[600], text[2000], back[2000];
  if (mkdir(dir, 0755) && errno != EEXIST) return result(1);
#define TIMED(kind, call) do { \
    double before = now_ms(); \
    if (!(call)) wrong++; \
    double took = now_ms() - before; \
    if (took > most[kind]) most[kind] = took; \
    over[0] += took > 10; over[1] += took > 50; over[2] += took > 200; \
  } while (0)
  struct stat st;
  while (now_ms() < end && (!*stop || access(stop, F_OK))) {
    int fd, n = turns++ % 40, seen = 0;
    snprintf(a, sizeof a, "%s/new-%d", dir, n);
    snprintf(b, sizeof b, "%s/a longer name for file number %d", dir, n);
    memset(text, 'a' + turns % 26, sizeof text);
    TIMED(CREATE, (fd = open(a, O_CREAT | O_WRONLY | O_TRUNC, 0644)) >= 0);
    TIMED(WRITE, write(fd, text, sizeof text) == sizeof text);
    TIMED(CLOSE, !close(fd));
    TIMED(STAT, !stat(a, &st) && st.st_size == sizeof text);
    TIMED(RENAME, !rename(a, b));
    TIMED(OPEN, (fd = open(b, O_RDONLY)) >= 0);
    TIMED(READ, read(fd, back, sizeof back) == sizeof back && !memcmp(text, back, sizeof back));
    close(fd);
    if (turns % 40) continue;
    DIR *names = 0;
    TIMED(LIST, (names = opendir(dir)) != 0);
    while (names && readdir(names)) seen++;
    if (names) closedir(names);
    if (seen != 42) wrong++;
    for (int i = 0; i < 40; i++) {
      snprintf(b, sizeof b, "%s/a longer name for file number %d", dir, i);
      TIMED(REMOVE, !unlink(b));
    }
  }
#undef TIMED
  printf("{\"turns\":%ld,\"wrong\":%ld,\"over10\":%ld,\"over50\":%ld,\"over200\":%ld", turns, wrong, over[0], over[1], over[2]);
  for (int kind = 0; kind < KINDS; kind++) printf(",\"%s\":%.1f", kinds[kind], most[kind]);
  puts("}");
  return wrong != 0;
}

// Write a file of `mib` MiB, read it from beginning to end and then a page here and there. `rounds` times. Prints the
// time in those calls, the slowest one in ms, and how many blocks were wrong.
enum { BLOCK = 1 << 16, PAGE = 4096, PAGES_READ = 2000 };
static void fill(uint32_t *words, uint32_t block, uint32_t round) {
  for (uint32_t i = 0; i < BLOCK / 4; i++) words[i] = (block * 0x9e3779b1u) ^ (i * 0x85ebca6bu) ^ round;
}
static int big(const char *path, int mib, int rounds) {
  static uint32_t expected[BLOCK / 4], got[BLOCK / 4];
  long wrong = 0, blocks = (long)mib * ((1 << 20) / BLOCK);
  int fd = open(path, O_CREAT | O_RDWR, 0644);
  if (fd < 0) return result(1);
  for (int round = 0; round < rounds; round++) {
    double took[3] = {0}, most[3] = {0}, before, ms;
#define TIMED(kind, call) (before = now_ms(), (call) ? 0 : wrong++, ms = now_ms() - before, took[kind] += ms, most[kind] = ms > most[kind] ? ms : most[kind])
    for (long block = 0; block < blocks; block++) {
      fill(expected, block, round);
      TIMED(0, pwrite(fd, expected, BLOCK, block * (off_t)BLOCK) == BLOCK);
      if (wrong) return perror(path), 1;
    }
    for (long block = 0; block < blocks; block++) {
      TIMED(1, pread(fd, got, BLOCK, block * (off_t)BLOCK) == BLOCK);
      fill(expected, block, round);
      if (memcmp(expected, got, BLOCK)) wrong++;
    }
    uint32_t random = 1;
    for (int i = 0; i < PAGES_READ; i++) {
      random = random * 1103515245u + 12345u;
      long page = (random >> 4) % (blocks * (BLOCK / PAGE)), block = page / (BLOCK / PAGE), within = page % (BLOCK / PAGE) * PAGE;
      TIMED(2, pread(fd, got, PAGE, page * (off_t)PAGE) == PAGE);
      fill(expected, block, round);
      if (memcmp((char *)expected + within, got, PAGE)) wrong++;
    }
#undef TIMED
    printf("{\"mib\":%d,\"round\":%d,\"wrong\":%ld,\"writeMs\":%.1f,\"readMs\":%.1f,\"pageMs\":%.1f,\"slowest\":[%.1f,%.1f,%.1f]}\n", mib, round, wrong, took[0], took[1], took[2], most[0], most[1], most[2]);
    fflush(stdout);
  }
  close(fd);
  return wrong != 0;
}

static int one(int argc, char **argv) {
  const char *what = argv[0], *a = argc > 1 ? argv[1] : "", *b = argc > 2 ? argv[2] : "";
  if (!strcmp(what, "nap")) return nap(atoi(a)), 0;
  if (!strcmp(what, "stat")) return show(a);
  if (!strcmp(what, "link")) return result(link(a, b));
  if (!strcmp(what, "symlink")) return result(symlink(a, b));
  if (!strcmp(what, "mv")) return result(rename(a, b));
  if (!strcmp(what, "rm")) return result(unlink(a));
  if (!strcmp(what, "rmdir")) return result(rmdir(a));
  if (!strcmp(what, "mkdir")) return result(mkdir(a, 0755));
  if (!strcmp(what, "chmod")) return result(chmod(a, strtol(b, 0, 8)));
  if (!strcmp(what, "truncate")) return result(truncate(a, atoll(b)));
  if (!strcmp(what, "access")) return result(access(a, R_OK));
  if (!strcmp(what, "path")) return result((open)(a, O_PATH) < 0);
  if (!strcmp(what, "spawn")) return spawns(a, b, argv[3]);
  if (!strcmp(what, "ring")) return rings(a, b, argc > 3 ? argv[3] : 0);
  if (!strcmp(what, "names")) return names(a);
  if (!strcmp(what, "same")) return same(a, b);
  if (!strcmp(what, "where")) return where(a);
  if (!strcmp(what, "target")) return target(a);
  if (!strcmp(what, "cd")) return result(chdir(a));
  if (!strcmp(what, "busy")) return busy(a, atoi(b), argc > 3 ? argv[3] : "");
  if (!strcmp(what, "big")) return big(a, atoi(b), argc > 3 ? atoi(argv[3]) : 1);
  if (!strcmp(what, "save")) {
    int fd = open(a, O_RDONLY);
    return result(fd < 0 || fsync(fd) || close(fd));
  }
  printf("%s?\n", what);
  return 2;
}
int main(int argc, char **argv) {
  int bad = 0;
  for (int at = 1; at < argc;) {
    int end = at;
    while (end < argc && strcmp(argv[end], "--")) end++;
    bad |= one(end - at, argv + at);
    fflush(stdout);
    at = end + 1;
  }
  return bad;
}
