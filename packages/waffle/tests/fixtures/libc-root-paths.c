#define _GNU_SOURCE
#include <assert.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <wasi/libc.h>

#ifdef __wasm_atomics__
#include <pthread.h>
#include <stdatomic.h>

static atomic_int ready, running;
static void *reset(void *arg) {
  atomic_store(&ready, 1);
  while (!atomic_load(&running)) {}
  for (int i = 0; i < 100; ++i) {
    int fd = open("/dev/null", O_RDONLY);
    assert(fd >= 0 && close(fd) == 0);
    __wasilibc_reset_preopens();
  }
  return NULL;
}

static void stress(void) {
  pthread_t peer;
  assert(pthread_create(&peer, NULL, reset, NULL) == 0);
  while (!atomic_load(&ready)) {}
  atomic_store(&running, 1);
  for (int i = 0; i < 100; ++i) {
    const char *dir = i % 2 ? "/work" : "/";
    char path[64];
    assert(chdir(dir) == 0);
    assert(getcwd(path, sizeof(path)) && !strcmp(path, dir));
  }
  assert(pthread_join(peer, NULL) == 0);
}

static void check_time(void) {
  assert(setenv("TZ", "UTC-5:30", 1) == 0);
  tzset();
  time_t epoch = 0;
  struct tm local;
  assert(localtime_r(&epoch, &local));
  assert(local.tm_hour == 5 && local.tm_min == 30);
}

int main(void) {
  check_time();
  assert(mkdir("/work", 0700) == 0);
  int directory = open("/work", O_RDONLY | O_DIRECTORY);
  assert(directory >= 0 && close(3) == 0);
  assert(chdir("/work") == 0);
  struct stat here, other;
  assert(fstatat(AT_FDCWD, "", &here, AT_EMPTY_PATH) == 0);
  assert(fstat(directory, &other) == 0 && S_ISDIR(here.st_mode) && here.st_ino == other.st_ino);
  DIR *dir = opendir("/");
  assert(dir && readdir(dir) && closedir(dir) == 0);
  int fd = open("/a", O_CREAT | O_RDWR, 0600);
  assert(fd >= 0 && write(fd, "a", 1) == 1);
  assert(renameat(999, "/a", AT_FDCWD, "rel") == 0);
  assert(rename("/work/rel", "/a") == 0);
  assert(linkat(999, "/a", directory, "b", 0) == 0);
  assert(stat("/work/b", &here) == 0 && fstat(fd, &other) == 0 && here.st_ino == other.st_ino);
  assert(close(fd) == 0 && close(directory) == 0);
  stress();
  return 0;
}
#else
#include <wasi/libc-find-relpath.h>

static int lookup(const char *path) {
  const char *prefix, *relative;
  return __wasilibc_find_abspath(path, &prefix, &relative);
}

static char marker(const char *path) {
  int fd = open(path, O_RDONLY);
  char byte;
  assert(fd >= 0 && read(fd, &byte, 1) == 1 && close(fd) == 0);
  return byte;
}

int main(int argc, char **argv) {
  assert(argc == 2);
  const char *mode = argv[1];
  const char *a = "/a/marker", *b = "/b/marker";
  int source = lookup(a), target = lookup(b);
  assert(source >= 0 && target >= 0 && source != target);
  assert(marker(a) == 'a' && marker(b) == 'b');
  if (!strcmp(mode, "move")) {
    assert(__wasilibc_fd_renumber(source, target) == 0);
    assert(lookup(a) == target && lookup(b) == -1 && marker(a) == 'a');
    return 0;
  }
  if (!strcmp(mode, "node")) {
    assert(dup2(target, source) == -1 && errno == ENOTSUP);
    assert(lookup(a) == source && marker(a) == 'a');
    return 0;
  }
  if (!strcmp(mode, "close")) {
    assert(close(source) == 0);
    assert(open("/b", O_RDONLY | O_DIRECTORY) == source);
  } else if (!strcmp(mode, "dup2")) {
    assert(dup2(target, source) == source);
  } else {
    assert(!strcmp(mode, "dup3"));
    assert(dup3(target, source, O_CLOEXEC) == source);
  }
  assert(lookup(a) == -1 && open(a, O_RDONLY) == -1);
  assert(lookup(b) == target && marker(b) == 'b');
  return 0;
}
#endif
