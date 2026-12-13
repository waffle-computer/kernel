#include <fcntl.h>
#include <spawn.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include "libc-fixture.h"
#ifdef __wasi__
#include <wasi/api.h>
#endif
#if !defined(__wasi__) || defined(__wasm_atomics__)
#include <pthread.h>
#define WITH_SIBLING
#endif

extern char **environ;
enum { ORDINARY, NULL_DEV, ZERO_DEV, FULL_DEV, RANDOM_DEV, URANDOM_DEV, COUNT };
enum { STAGED_FD = 40 };
static const char *paths[COUNT] = {
    "ordinary", "/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom",
};
static struct descriptors {
  int opened, copy, replaced;
} files[COUNT];

static void describe(const char *role, int index, const char *how, int fd, mode_t mode) {
  struct stat st;
  check(fstat(fd, &st) == 0, "fstat");
  check((st.st_mode & S_IFMT) == (mode & S_IFMT), "fstat matches stat");
  check(isatty(fd) == 0, "isatty");
  int flags = fcntl(fd, F_GETFL);
  check(flags >= 0 && (flags & O_ACCMODE) == O_RDWR, "F_GETFL access");
#ifdef __wasi__
  __wasi_fdstat_t info;
  check(__wasi_fd_fdstat_get(fd, &info) == 0, "fd_fdstat_get");
  __wasi_rights_t cursor = __WASI_RIGHTS_FD_SEEK | __WASI_RIGHTS_FD_TELL;
  check((info.fs_rights_base & cursor) == cursor, "seek and tell rights");
  __wasi_filetype_t expected =
      S_ISCHR(st.st_mode) ? __WASI_FILETYPE_CHARACTER_DEVICE : __WASI_FILETYPE_REGULAR_FILE;
  if (info.fs_filetype != expected)
    say("%s %s %s fdstat=%u fstat=%u\n", role, paths[index], how,
        (unsigned)info.fs_filetype, (unsigned)expected);
#endif
}

static void inspect(const char *role) {
  for (int i = 0; i < COUNT; ++i) {
    struct stat st;
    check(stat(paths[i], &st) == 0, paths[i]);
    check(i == ORDINARY ? S_ISREG(st.st_mode) : S_ISCHR(st.st_mode), "stat type");
    describe(role, i, "open", files[i].opened, st.st_mode);
    describe(role, i, "dup", files[i].copy, st.st_mode);
    describe(role, i, "dup2", files[i].replaced, st.st_mode);
  }
}

static void null_positioned(void) {
  struct descriptors d = files[NULL_DEV];
  char byte = 'x';
  check(pwrite(d.replaced, "ab", 0, 17) == 0, "empty null pwrite");
  check(pwrite(d.replaced, "ab", 2, 23) == 2, "null pwrite");
  check(pread(d.copy, &byte, 0, 31) == 0, "empty null pread");
  check(pread(d.copy, &byte, 1, 47) == 0 && byte == 'x', "null pread");
  check(lseek(d.opened, 0, SEEK_CUR) == 0, "null cursor");
  say("null positional writes discarded, reads at EOF, cursor unchanged\n");
}

#ifdef WITH_SIBLING
static void *sibling(void *unused) {
  inspect("sibling");
  null_positioned();
  return NULL;
}
#endif

static void spawn_child(char *self) {
  char numbers[COUNT][40];
  char *args[COUNT + 3] = {self, "child"};
  for (int i = 0; i < COUNT; ++i) {
    struct descriptors d = files[i];
    snprintf(numbers[i], sizeof numbers[i], "%d,%d,%d", d.opened, d.copy, d.replaced);
    args[i + 2] = numbers[i];
  }
  pid_t pid;
  int status;
  posix_spawn_file_actions_t actions;
  check(posix_spawn_file_actions_init(&actions) == 0, "file actions");
  check(posix_spawn_file_actions_addopen(&actions, STAGED_FD, paths[FULL_DEV], O_RDWR, 0) == 0,
        "addopen");
  check(posix_spawn(&pid, self, &actions, NULL, args, environ) == 0, "posix_spawn");
  check(posix_spawn_file_actions_destroy(&actions) == 0, "destroy actions");
  check(waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0, "child");
}

static void result(const char *op, long long value) {
  if (value >= 0) {
    say(" %s=%lld", op, value);
    return;
  }
  check(errno == ENOSPC || errno == ESPIPE, op);
  say(" %s=%s", op, errno == ENOSPC ? "ENOSPC" : "ESPIPE");
}

static void exercise(int index) {
  struct descriptors d = files[index];
  say("%s", paths[index]);
  result("empty", write(d.opened, "x", 0));
  result("set", lseek(d.opened, 100, SEEK_SET));
  result("pwrite-empty", pwrite(d.replaced, "x", 0, 0));
  result("dup-cur", lseek(d.copy, 0, SEEK_CUR));
  result("end", lseek(d.opened, 0, SEEK_END));
  result("one", write(d.opened, "x", 1));
  say("\n");
}

int main(int argc, char **argv) {
  if (argc == COUNT + 2) {
    for (int i = 0; i < COUNT; ++i) {
      struct descriptors *d = &files[i];
      check(sscanf(argv[i + 2], "%d,%d,%d", &d->opened, &d->copy, &d->replaced) == 3, "child fds");
    }
    inspect(argv[1]);
    describe(argv[1], FULL_DEV, "addopen", STAGED_FD, S_IFCHR);
#ifndef __wasm_atomics__
    // The shared-memory profile cannot replace its image (docs/host-abi.md).
    if (strcmp(argv[1], "child") == 0) {
      argv[1] = "exec";
      execv(argv[0], argv);
      check(0, "execv");
    }
#endif
    say("inherited open, dup and dup2 checked\n");
    return 0;
  }
  check(argc == 1, "argc");
  for (int i = 0; i < COUNT; ++i) {
    int flags = i == ORDINARY ? O_RDWR | O_CREAT | O_TRUNC : O_RDWR;
    files[i].opened = open(paths[i], flags, 0600);
    check(files[i].opened >= 0, paths[i]);
  }
  check(write(files[ORDINARY].opened, "abc", 3) == 3, "seed");
  for (int i = 0; i < COUNT; ++i) {
    struct descriptors *d = &files[i];
    d->copy = dup(d->opened);
    d->replaced = dup(files[i == ORDINARY ? FULL_DEV : ORDINARY].opened);
    check(d->copy >= 0 && d->replaced >= 0, "dup");
    check(dup2(d->opened, d->replaced) == d->replaced, "dup2");
  }
  inspect("main");
  say("main checked open, dup and dup2\n");
#ifdef WITH_SIBLING
  pthread_t thread;
  check(pthread_create(&thread, NULL, sibling, NULL) == 0, "pthread_create");
  check(pthread_join(thread, NULL) == 0, "pthread_join");
#else
  null_positioned();
#endif
  spawn_child(argv[0]);
  exercise(NULL_DEV);
  exercise(ZERO_DEV);
  exercise(FULL_DEV);
  exercise(ORDINARY);
  for (int i = 0; i < COUNT; ++i) {
    struct descriptors d = files[i];
    check(!close(d.opened) && !close(d.copy) && !close(d.replaced), "close");
  }
  return 0;
}
