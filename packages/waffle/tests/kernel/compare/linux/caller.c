/*
 * Programs on real Linux whose system calls a test makes for them, see `sandbox.ts`. Each is a process that waits for a request on a
 * FIFO of its own, makes that call, and answers what it returned. What the calls read and write is in memory that the test shares.
 *
 * caller MEMORY FIFOS ROOT PROCESSES
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <setjmp.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

/* The same numbers are in `sandbox.ts`. */
#define MEMORY_AT 0x100000000UL
#define ROOM (1UL << 20)
#define FIRST_FD 1024
#define TERMINALS (FIRST_FD + 400)
#define ERRORS (TERMINALS + 1)
#define GIVE_UP 40
enum { FORK = -1, HANDLE = -2 };

struct request {
  int64_t number;
  int64_t args[6];
};

static sigjmp_buf again;

static void must(int is_right, const char *what) {
  if (is_right) return;
  perror(what);
  _exit(1);
}
static int request_fd(int process) { return FIRST_FD + process * 2; }

/* The test has seen that the call waits, and goes on without it. */
static void give_up(int signal) {
  (void)signal;
  siglongjmp(again, 1);
}
static int own;
/* The test sees which handlers ran. */
static void ran(int signal) {
  *(volatile int *)(MEMORY_AT + ROOM * (own + 1) - 8) |= 1 << signal;
}
static void set_handler(int signal, void (*handler)(int), int flags) {
  struct sigaction action = {.sa_handler = handler, .sa_flags = flags};
  sigemptyset(&action.sa_mask);
  sigaction(signal, &action, NULL);
}

static int64_t make(const struct request *request);
static void serve(int process) {
  own = process;
  struct request request;
  sigsetjmp(again, 1);
  while (read(request_fd(process), &request, sizeof request) == sizeof request) {
    int64_t answer = make(&request);
    must(write(request_fd(process) + 1, &answer, sizeof answer) == sizeof answer, "answer");
  }
  _exit(0);
}
static int64_t make(const struct request *request) {
  const int64_t *a = request->args;
  if (request->number == HANDLE) {
    set_handler((int)a[0], ran, SA_RESTART);
    return 0;
  }
  if (request->number != FORK) {
    long answer = syscall(request->number, a[0], a[1], a[2], a[3], a[4], a[5]);
    return answer < 0 ? -errno : answer;
  }
  pid_t child = fork();
  if (child == 0) serve((int)a[0]);
  return child < 0 ? -errno : child;
}

static void begin(int process, uid_t uid, gid_t gid) {
  if (fork() != 0) return;
  setsid();
  must(setgroups(0, NULL) == 0 && setresgid(gid, gid, gid) == 0, "group");
  must(setresuid(uid, uid, uid) == 0, "user");
  serve(process);
}
/* A file of the real system in ours. */
static void bind_file(const char *root, const char *path) {
  char place[4096];
  snprintf(place, sizeof place, "%s%s", root, path);
  close(open(place, O_CREAT | O_WRONLY, 0666));
  must(mount(path, place, NULL, MS_BIND, NULL) == 0, path);
}

int main(int count, char **args) {
  must(count == 5, "four arguments");
  const char *root = args[3];
  int processes = atoi(args[4]);
  struct rlimit many = {4096, 4096};
  must(setrlimit(RLIMIT_NOFILE, &many) == 0, "limit");
  int memory = open(args[1], O_RDWR);
  must(mmap((void *)MEMORY_AT, ROOM * processes, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_FIXED,
            memory, 0) != MAP_FAILED, "memory");
  for (int i = 0; i < processes * 2; i++) {
    char path[4096];
    snprintf(path, sizeof path, "%s/%d", args[2], i);
    int fifo = open(path, O_RDWR);
    must(dup3(fifo, FIRST_FD + i, O_CLOEXEC) >= 0, "fifo");
    close(fifo);
  }
  must(mount("tmpfs", root, "tmpfs", MS_NOATIME, "mode=755") == 0, "tmpfs");
  char place[4096];
  snprintf(place, sizeof place, "%s/terminals", root);
  mkdir(place, 0755);
  must(mount("devpts", place, "devpts", 0, "newinstance,ptmxmode=0666,mode=620") == 0, "devpts");
  int terminals = open(place, O_RDONLY | O_DIRECTORY);
  must(dup3(terminals, TERMINALS, O_CLOEXEC) >= 0, "terminals");
  close(terminals);
  /* It has no name in the tree that the test sees. */
  must(umount2(place, MNT_DETACH) == 0 && rmdir(place) == 0, "no terminals");
  snprintf(place, sizeof place, "%s/dev", root);
  mkdir(place, 0755);
  bind_file(root, "/dev/null");
  bind_file(root, "/dev/tty");
  must(chdir(root) == 0 && chroot(root) == 0, "root");
  umask(022);
  for (int fd = 0; fd < FIRST_FD; fd++) if (fd != 2) close(fd);
  dup3(2, ERRORS, O_CLOEXEC);
  close(2);
  struct rlimit usual = {FIRST_FD, 4096};
  setrlimit(RLIMIT_NOFILE, &usual);
  signal(SIGHUP, SIG_DFL);
  set_handler(GIVE_UP, give_up, 0);
  /* The users of the tests, see `USERS` in `../world.ts`. */
  begin(0, 0, 0);
  begin(1, 1000, 100);
  begin(2, 1001, 100);
  begin(3, 1002, 200);
  /* Number 1 only looks, for the test. A user who is over stays there for it to see. */
  serve(processes - 1);
}
