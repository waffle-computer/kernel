/* Whose are the locks of a file after a fork, an exec, a close and an end? */
#include "common.h"
#include <signal.h>
#include <sys/file.h>

static int to_child[2], to_parent[2];

static struct flock range(int type, off_t at) {
  return (struct flock){.l_type = (short)type, .l_whence = SEEK_SET, .l_start = at, .l_len = 1};
}
#ifdef __wasm__
/* The C library has these locks only for processes, not for open files. The kernel has both. See docs/host-abi.md, "Byte-range locks". */
enum { F_OFD_GETLK = 3, F_OFD_SETLK = 4 };
__attribute__((import_module("runtime_fs"), import_name("fd_lock"))) extern int32_t fd_lock(uint32_t, uint32_t, uint32_t,
                                                                                            uint32_t, int64_t, int64_t, void *);
struct held {
  int32_t type, pid;
  int64_t start, length;
};
static int ask(int fd, int command, struct flock *lock) {
  if (command != F_OFD_GETLK && command != F_OFD_SETLK) return fcntl(fd, command, lock);
  struct held held = {0};
  errno = fd_lock((uint32_t)fd, (uint32_t)command, (uint32_t)lock->l_type, SEEK_SET, lock->l_start, lock->l_len, &held);
  if (errno != 0) return -1;
  if (command == F_OFD_GETLK) lock->l_type = (short)held.type, lock->l_pid = held.pid;
  return 0;
}
#else
static int ask(int fd, int command, struct flock *lock) { return fcntl(fd, command, lock); }
#endif
static const char *take(int fd, int command, int type, off_t at) {
  struct flock lock = range(type, at);
  int result = ask(fd, command, &lock);
  return result < 0 && errno == EACCES ? "EAGAIN" : answer(result);
}
/* Who stands in the way of a lock for writing? */
static const char *holder(int fd, int command, off_t at, pid_t parent) {
  struct flock lock = range(F_WRLCK, at);
  must(ask(fd, command, &lock), "who has the lock");
  if (lock.l_type == F_UNLCK) return "nobody";
  if (lock.l_pid == parent) return "the parent";
  return lock.l_pid == -1 ? "an open file" : "somebody else";
}
static int opened(const char *path, int flags) { return (int)must(open(path, O_RDWR | O_CREAT | flags, 0644), path); }
static void lines_between(void) {
  two_ends(to_child);
  two_ends(to_parent);
}
static void turn(void) {
  tell(to_child[1], 't');
  expect(to_parent[0], 't');
}
static void answer_turn(void) { tell(to_parent[1], 't'); }
static void next_turn(void) {
  answer_turn();
  expect(to_child[0], 't');
}

static void fork_shares(char **args) {
  (void)args;
  lines_between();
  int fd = opened("locked", 0), other = opened("locked", 0);
  printf("parent: process %s, open file %s, whole file %s\n", take(fd, F_SETLK, F_WRLCK, 0),
         take(fd, F_OFD_SETLK, F_WRLCK, 1), answer(flock(fd, LOCK_EX)));
  pid_t parent = getpid(), child = checked(fork());
  if (child == 0) {
    expect(to_child[0], 't');
    printf("child: byte 0 has %s, taking it: %s\n", holder(fd, F_GETLK, 0, parent), take(fd, F_SETLK, F_WRLCK, 0));
    printf("child: byte 1 has %s through the same open file, %s through another\n", holder(fd, F_OFD_GETLK, 1, parent),
           holder(other, F_OFD_GETLK, 1, parent));
    printf("child lets byte 1 go: %s\n", take(fd, F_OFD_SETLK, F_UNLCK, 1));
    next_turn();
    printf("child lets the whole file go: %s\n", answer(flock(fd, LOCK_UN)));
    next_turn();
    close(other);
    close(fd);
    int again = opened("locked", 0);
    printf("child closed its files, byte 0 has %s\n", holder(again, F_GETLK, 0, parent));
    next_turn();
    printf("the parent closed another file on it, byte 0 has %s\n", holder(again, F_GETLK, 0, parent));
    answer_turn();
    _exit(0);
  }
  turn();
  printf("parent: byte 1 has %s\n", holder(other, F_OFD_GETLK, 1, parent));
  printf("parent, whole file through another open file: %s\n", answer(flock(other, LOCK_EX | LOCK_NB)));
  turn();
  printf("and now: %s\n", answer(flock(other, LOCK_EX | LOCK_NB)));
  turn();
  /* POSIX: a process loses its locks on a file when it closes any descriptor of that file. */
  close(other);
  turn();
  puts(end_of(child));
}

static void outlives(char **args) {
  (void)args;
  lines_between();
  int fd = opened("locked", 0);
  must(flock(fd, LOCK_EX), "flock");
  take(fd, F_OFD_SETLK, F_WRLCK, 1);
  pid_t child = checked(fork());
  if (child == 0) {
    expect(to_child[0], 't');
    _exit(0);
  }
  close(fd);
  int other = opened("locked", 0);
  printf("the parent closed it, the child has it: %s, byte 1 has %s\n", answer(flock(other, LOCK_EX | LOCK_NB)),
         holder(other, F_OFD_GETLK, 1, 0));
  tell(to_child[1], 't');
  puts(end_of(child));
  printf("the child has ended: %s, byte 1 has %s\n", answer(flock(other, LOCK_EX | LOCK_NB)), holder(other, F_OFD_GETLK, 1, 0));
  child = checked(fork());
  if (child == 0) _exit(0);
  puts(end_of(child));
  int third = opened("locked", 0);
  printf("a child that ends takes no lock of its parent along: %s\n", answer(flock(third, LOCK_EX | LOCK_NB)));
}

static void folder(char **args) {
  (void)args;
  lines_between();
  must(mkdir("folder", 0755), "mkdir");
  int fd = (int)must(open("folder", O_RDONLY | O_DIRECTORY), "open");
  must(flock(fd, LOCK_EX), "flock");
  pid_t child = checked(fork());
  if (child == 0) {
    expect(to_child[0], 't');
    int other = (int)must(open("moved", O_RDONLY | O_DIRECTORY), "open");
    printf("child, a folder that was renamed: %s through another, ", answer(flock(other, LOCK_EX | LOCK_NB)));
    printf("%s through its own\n", answer(flock(fd, LOCK_EX | LOCK_NB)));
    _exit(0);
  }
  must(rename("folder", "moved"), "rename");
  tell(to_child[1], 't');
  puts(end_of(child));
}

static void look(char **args) {
  int kept = atoi(args[0]);
  int marked = atoi(args[1]);
  printf("after exec: the kept file %s, the marked one %s\n", answer(fcntl(kept, F_GETFD)), answer(fcntl(marked, F_GETFD)));
  tell(atoi(args[2]), 't');
  expect(atoi(args[3]), 't');
}
static void exec_keeps(char **args) {
  (void)args;
  lines_between();
  pid_t child = checked(fork());
  if (child == 0) {
    int kept = opened("kept", 0), marked = opened("marked", O_CLOEXEC);
    take(kept, F_SETLK, F_WRLCK, 0);
    take(marked, F_SETLK, F_WRLCK, 0);
    next_turn();
    static char numbers[4][12];
    const int all[] = {kept, marked, to_parent[1], to_child[0]};
    for (int at = 0; at < 4; at++) snprintf(numbers[at], sizeof numbers[at], "%d", all[at]);
    char *command[] = {"locks", "look", numbers[0], numbers[1], numbers[2], numbers[3], NULL};
    execv(path_of("locks"), command);
    _exit(1);
  }
  expect(to_parent[0], 't');
  int kept = opened("kept", 0), marked = opened("marked", 0);
  printf("before: %s, %s\n", take(kept, F_SETLK, F_WRLCK, 0), take(marked, F_SETLK, F_WRLCK, 0));
  tell(to_child[1], 't');
  expect(to_parent[0], 't');
  printf("the kept file: %s, the one that exec closed: %s\n", take(kept, F_SETLK, F_WRLCK, 0),
         take(marked, F_SETLK, F_WRLCK, 0));
  tell(to_child[1], 't');
  puts(end_of(child));
  printf("at the end: %s\n", take(kept, F_SETLK, F_WRLCK, 0));
}

static void on_signal(int signal) { (void)signal; }
static void waits(char **args) {
  (void)args;
  lines_between();
  int fd = opened("locked", 0);
  take(fd, F_SETLK, F_WRLCK, 0);
  pid_t child = checked(fork());
  if (child == 0) {
    struct sigaction action = {.sa_handler = on_signal};
    sigaction(SIGUSR1, &action, NULL);
    answer_turn();
    printf("a signal ends the wait: %s\n", take(fd, F_SETLKW, F_WRLCK, 0));
    signal(SIGUSR1, SIG_IGN);
    answer_turn();
    printf("then it gets the lock: %s\n", take(fd, F_SETLKW, F_WRLCK, 0));
    _exit(0);
  }
  expect(to_parent[0], 't');
  struct pollfd done = {to_parent[0], POLLIN, 0};
  /* One signal could come before the wait, and then never again. */
  while (poll(&done, 1, 5) == 0) send_to(child, SIGUSR1);
  expect(to_parent[0], 't');
  state_until(proc_path(child, "stat"), 'S');
  take(fd, F_SETLK, F_UNLCK, 0);
  puts(end_of(child));
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"fork", fork_shares}, {"outlives", outlives}, {"folder", folder}, {"look", look},
                                     {"exec", exec_keeps}, {"waits", waits}, {0}},
              args);
}
