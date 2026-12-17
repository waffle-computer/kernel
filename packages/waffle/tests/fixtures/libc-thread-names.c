// libc's pthread_setname_np/getname_np on Waffle. Mode "procfs" names threads through the real
// procfs and checks that each call returns the descriptor it opened to the shared table, from
// any working directory. Mode "no-procfs" runs with a world-writable tmpfs at /proc and checks
// that a missing comm, a planted file, a FIFO and symbolic links are all refused untouched.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

enum { NAME_SIZE = 16, ROUNDS = 64, DIR_MODE = 0755, FILE_MODE = 0644 };
static const char planted[] = "planted\n";

static void check(int ok, const char *what) {
  if (ok) return;
  fprintf(stderr, "FAIL thread names: %s (errno %d)\n", what, errno);
  _exit(1);
}

static void expect_name(pthread_t thread, const char *expected) {
  char name[NAME_SIZE];
  check(pthread_getname_np(thread, name, sizeof name) == 0, "get");
  check(!strcmp(name, expected), expected);
}

static void expect_comm(pid_t tid, const char *expected) {
  char path[64], line[NAME_SIZE + 1] = {0};
  snprintf(path, sizeof path, "/proc/self/task/%d/comm", (int)tid);
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  check(fd >= 0, "open comm");
  ssize_t length = read(fd, line, NAME_SIZE);
  check(length > 0 && line[length - 1] == '\n', "read comm");
  line[length - 1] = 0;
  check(!strcmp(line, expected), "comm disagrees with pthread_getname_np");
  check(!close(fd), "close comm");
}

// The descriptors /proc/self/fd lists, so a leaked naming descriptor shows up.
static int count_descriptors(void) {
  DIR *dir = opendir("/proc/self/fd");
  check(dir != NULL, "open /proc/self/fd");
  int count = 0;
  for (struct dirent *entry; (entry = readdir(dir));) count += entry->d_name[0] != '.';
  check(!closedir(dir), "close /proc/self/fd");
  return count;
}

static int lowest_free(void) {
  int fd = open("/dev/null", O_RDONLY | O_CLOEXEC);
  check(fd >= 0, "open /dev/null");
  check(!close(fd), "close /dev/null");
  return fd;
}

static pthread_barrier_t gate;
static pid_t peer_tid;

static void sync_pair(void) {
  int rc = pthread_barrier_wait(&gate);
  check(rc == 0 || rc == PTHREAD_BARRIER_SERIAL_THREAD, "barrier");
}

// Each side renames itself and the other while its sibling opens and closes descriptors.
static void churn(pthread_t other, const char *self_name, const char *other_name) {
  for (int round = 0; round < ROUNDS; round++) {
    check(!pthread_setname_np(pthread_self(), self_name), "set self");
    check(!pthread_setname_np(other, other_name), "set other");
    char name[NAME_SIZE];
    check(!pthread_getname_np(other, name, sizeof name), "get other");
    int fd = open("/dev/null", O_RDONLY | O_CLOEXEC);
    check(fd >= 0 && !close(fd), "churn descriptor");
  }
}

static pthread_t leader;

static void *peer(void *unused) {
  peer_tid = gettid();
  sync_pair();
  churn(leader, "peer", "leader");
  sync_pair();
  // Stay alive until the leader has renamed this thread from outside.
  sync_pair();
  return unused;
}

static void check_procfs(void) {
  leader = pthread_self();
  int descriptors = count_descriptors();
  int free_fd = lowest_free();
  check(!pthread_setname_np(leader, "first"), "set leader");
  expect_name(leader, "first");
  expect_comm(gettid(), "first");
  check(lowest_free() == free_fd, "naming kept a descriptor");

  // A relative working directory does not change where names go.
  check(!chdir("/tmp"), "chdir /tmp");
  check(!pthread_setname_np(leader, "moved"), "set after chdir");
  expect_comm(gettid(), "moved");

  check(!pthread_barrier_init(&gate, NULL, 2), "barrier init");
  pthread_t other;
  check(!pthread_create(&other, NULL, peer, NULL), "create");
  sync_pair();
  churn(other, "leader", "peer");
  sync_pair();
  check(!pthread_setname_np(other, "named"), "set peer");
  expect_name(other, "named");
  expect_comm(peer_tid, "named");
  sync_pair();
  check(!pthread_join(other, NULL), "join");
  check(!pthread_barrier_destroy(&gate), "barrier destroy");
  check(lowest_free() == free_fd, "naming leaked a shared descriptor");
  check(count_descriptors() == descriptors, "descriptor count changed");
  puts("procfs names agree with comm and close every descriptor");
}

static void check_refused(int set_error, int get_error, const char *what) {
  char name[NAME_SIZE] = "unchanged";
  errno = EDOM;
  check(pthread_setname_np(pthread_self(), "spoof") == set_error, what);
  check(pthread_getname_np(pthread_self(), name, sizeof name) == get_error, what);
  check(errno == EDOM && !strcmp(name, "unchanged"), "refusal side effects");
}

static void plant_file(const char *path) {
  int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, FILE_MODE);
  check(fd >= 0, "create planted file");
  check(write(fd, planted, sizeof planted - 1) == sizeof planted - 1, "write planted file");
  check(!close(fd), "close planted file");
}

static void expect_planted(const char *path) {
  char line[sizeof planted];
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  check(fd >= 0, "reopen planted file");
  check(read(fd, line, sizeof line) == sizeof planted - 1 &&
            !memcmp(line, planted, sizeof planted - 1),
        "planted file changed");
  check(!close(fd), "close planted file");
}

// No reader: the non-blocking write open fails with ENXIO and the read open finds no procfs.
// With a reader, both opens succeed and the statfs check refuses them, so nothing is written.
static void check_fifo(const char *comm) {
  check(!mkfifo(comm, FILE_MODE), "plant FIFO");
  check_refused(ENXIO, ENOENT, "FIFO without a reader");
  int reader = open(comm, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
  check(reader >= 0, "open FIFO reader");
  check_refused(ENOENT, ENOENT, "FIFO with a reader");
  char byte;
  check(read(reader, &byte, 1) <= 0, "name reached the FIFO");
  check(!close(reader) && !unlink(comm), "remove FIFO");
}

static int count_terminals(void) {
  DIR *dir = opendir("/dev/pts");
  if (!dir) return -1;
  int count = 0;
  for (struct dirent *entry; (entry = readdir(dir));) count += entry->d_name[0] != '.';
  closedir(dir);
  return count;
}

static void check_symlinks(const char *comm, const char *task) {
  char target[96];
  snprintf(target, sizeof target, "%s/target", task);
  plant_file(target);
  check(!symlink(target, comm), "plant link to a file");
  check_refused(ELOOP, ELOOP, "link to a file");
  expect_planted(target);
  check(!unlink(comm) && !unlink(target), "remove link to a file");
  int terminals = count_terminals();
  check(!symlink("/dev/ptmx", comm), "plant link to /dev/ptmx");
  check_refused(ELOOP, ELOOP, "link to /dev/ptmx");
  check(count_terminals() == terminals, "link to /dev/ptmx allocated a terminal");
  check(!unlink(comm), "remove link to /dev/ptmx");
}

static void make_directory(const char *path) {
  check(!mkdir(path, DIR_MODE), path);
}

static void check_without_procfs(void) {
  int free_fd = lowest_free();
  check_refused(ENOENT, ENOENT, "missing procfs");
  char task[64], comm[80];
  snprintf(task, sizeof task, "/proc/self/task/%d", (int)gettid());
  snprintf(comm, sizeof comm, "%s/comm", task);
  make_directory("/proc/self");
  make_directory("/proc/self/task");
  make_directory(task);
  plant_file(comm);
  check_refused(ENOENT, ENOENT, "planted file");
  expect_planted(comm);
  check(!unlink(comm), "remove planted file");
  check_fifo(comm);
  check_symlinks(comm, task);
  check(lowest_free() == free_fd, "a refusal kept a descriptor");
  puts("missing procfs, planted file, FIFO and symbolic links refused");
}

int main(int argc, char **argv) {
  check(argc == 2, "usage: libc-thread-names procfs|no-procfs");
  if (!strcmp(argv[1], "procfs")) check_procfs();
  else if (!strcmp(argv[1], "no-procfs")) check_without_procfs();
  else check(0, "unknown mode");
  return 0;
}
