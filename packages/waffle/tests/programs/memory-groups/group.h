/*
 * What a program needs to run several processes in one memory. It asks the kernel itself and uses nothing of the C
 * library, which can't run at any address yet. On Linux a member is a process with CLONE_VM, so what both can do is
 * checked there too.
 */
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>

enum { PAGE = 65536, KILL = 9, TERMINATE = 15, PATIENCE_MS = 20000 };
enum answer { WOKEN, OTHER_VALUE, TIME_IS_OVER };
enum { FOREVER = -1 };
/* What the calls answer when they fail, negative. */
enum { E_BADF = 8, E_INVAL = 28, E_NOMEM = 48 };

/* What this program can do. A member gets the name of one and a number. The last one has no name. */
struct job {
  const char *name;
  int (*run)(uintptr_t argument);
};
extern const struct job jobs[];

/* Both answer the process number. A member runs in the memory of who starts it, a stranger in one of its own. */
static int start_member(const char *job, uintptr_t argument);
static int start_stranger(const char *job, uintptr_t argument);
/* Waits for it, and answers its status. A signal counts as 128 and its number. */
static int ended(int pid);
static void send(int pid, int signal);
static void rest(int ms);
static void write_all(const char *text, size_t length);
static enum answer wait_at(_Atomic int32_t *word, int32_t expected, int ms);
static int wake_at(_Atomic int32_t *word, int most);
/* Lets a signal end the program here. */
static void checkpoint(void);
_Noreturn static void leave(int status);

static size_t length_of(const char *text) {
  size_t length = 0;
  while (text[length]) length++;
  return length;
}
static int same(const char *a, const char *b) {
  while (*a && *a == *b) a++, b++;
  return *a == *b;
}
/* One line is one write, so that two processes don't mix theirs. */
struct line {
  char text[200];
  size_t length;
};
static void add(struct line *line, const char *text) {
  while (*text && line->length < sizeof line->text) line->text[line->length++] = *text++;
}
static void add_number(struct line *line, int64_t number) {
  char digits[24];
  size_t at = sizeof digits;
  uint64_t left = number < 0 ? -(uint64_t)number : (uint64_t)number;
  digits[--at] = 0;
  do digits[--at] = '0' + left % 10;
  while (left /= 10);
  if (number < 0) digits[--at] = '-';
  add(line, digits + at);
}
static void say(const char *text) {
  struct line line = {.length = 0};
  add(&line, text);
  add(&line, "\n");
  write_all(line.text, line.length);
}
static void say_number(const char *what, int64_t number) {
  struct line line = {.length = 0};
  add(&line, what);
  add(&line, ": ");
  add_number(&line, number);
  add(&line, "\n");
  write_all(line.text, line.length);
}
static void say_whether(const char *what, int is_so) {
  struct line line = {.length = 0};
  add(&line, what);
  add(&line, is_so ? ": yes\n" : ": no\n");
  write_all(line.text, line.length);
}
/* Waits until the word is no longer `value`, without a futex. */
static int32_t until_other_than(_Atomic int32_t *word, int32_t value) {
  for (int left = PATIENCE_MS; left > 0 && *word == value; left--) rest(1);
  if (*word == value) say("nothing has happened for a long time");
  return *word;
}

static int run_job(const char *name, uintptr_t argument) {
  for (const struct job *job = jobs; job->name; job++)
    if (same(job->name, name)) return job->run(argument);
  say("there is no such job");
  return 2;
}

#ifdef __wasm__
#define CALL(module, name) __attribute__((import_module(module), import_name(#name)))
CALL("wasi_snapshot_preview1", fd_write) int fd_write(int fd, const void *parts, size_t count, size_t *written);
CALL("wasi_snapshot_preview1", args_sizes_get) int args_sizes_get(size_t *count, size_t *bytes);
CALL("wasi_snapshot_preview1", args_get) int args_get(char **args, char *bytes);
CALL("wasi_snapshot_preview1", proc_exit) _Noreturn void proc_exit(int status);
CALL("runtime_proc", spawn) int spawn(const void *request, size_t size);
CALL("runtime_proc", exec) int exec(const void *request, size_t size);
CALL("runtime_proc", waitid) int waitid(int kind, int id, int options, int *out);
CALL("runtime_proc", kill) int kill(int pid, int signal);
CALL("runtime_proc", signal) int next_signal(int signal, int mode);
CALL("runtime_proc", clock_nanosleep) int clock_nanosleep(int clock, int flags, const void *time, void *left);
/* These answer a negative errno. */
CALL("runtime_shm", group_grow) int group_grow(uint32_t pages);
CALL("runtime_shm", shm_create) int shm_create(uint32_t length, uint32_t alignment, uint32_t out[2]);
CALL("runtime_shm", shm_attach) int shm_attach(uint32_t area, uint32_t *at);
CALL("runtime_shm", shm_detach) int shm_detach(uint32_t area);
CALL("runtime_shm", shm_pin) int shm_pin(uint32_t area, uint32_t *pin);
CALL("runtime_shm", shm_unpin) int shm_unpin(uint32_t pin);
CALL("runtime_shm", shm_route_group) int shm_route_group(uint32_t pin);
CALL("runtime_shm", shm_publish) int shm_publish(uint32_t kind, uint32_t area, uint32_t second, uint32_t meta, uint32_t *token);
CALL("runtime_shm", shm_publication_open) int shm_publication_open(uint32_t token, uint32_t kind, uint32_t out[7]);
CALL("runtime_shm", shm_withdraw) int shm_withdraw(uint32_t token);
CALL("runtime_shm", futex_wait32) int futex_wait32(_Atomic int32_t *word, int32_t expected, int64_t ns);
CALL("runtime_shm", futex_wait64) int futex_wait64(_Atomic int64_t *word, int64_t expected, int64_t ns);
CALL("runtime_shm", futex_wake) int futex_wake(void *word, int most);

enum { SHARE_MEMORY = 0x1000, P_PID = 1, WEXITED = 4, CLD_EXITED = 1, MONOTONIC = 1, LOOK_FOR_FATAL = 4 };
struct spawn_request {
  const char *path;
  char *const *args, *const *environment;
  const char *search;
  const void *actions, *mask, *defaults;
  int flags, group;
};
static char own_path[200];

void *memset(void *to, int byte, size_t length) {
  for (unsigned char *at = to; length--; at++) *at = (unsigned char)byte;
  return to;
}
void *memcpy(void *restrict to, const void *restrict from, size_t length) {
  for (size_t at = 0; at < length; at++) ((unsigned char *)to)[at] = ((const unsigned char *)from)[at];
  return to;
}

static void write_all(const char *text, size_t length) {
  size_t written;
  fd_write(1, (const uint32_t[]){(uint32_t)text, length}, 1, &written);
}
static int start(const char *job, uintptr_t argument, int flags) {
  struct line number = {.length = 0};
  add_number(&number, (int64_t)argument);
  char *args[] = {own_path, (char *)job, number.text, 0};
  struct spawn_request request = {.path = own_path, .args = args, .flags = flags};
  int pid = spawn(&request, sizeof request);
  if (pid < 0) say_number("the start failed", pid);
  return pid;
}
static int start_member(const char *job, uintptr_t argument) { return start(job, argument, SHARE_MEMORY); }
static int start_stranger(const char *job, uintptr_t argument) { return start(job, argument, 0); }
static int ended(int pid) {
  int out[8] = {0};
  int answer = waitid(P_PID, pid, WEXITED, out);
  if (answer < 0) return answer;
  return out[1] == CLD_EXITED ? out[2] : 128 + out[2];
}
static void send(int pid, int signal) { kill(pid, signal); }
static void rest(int ms) {
  struct {
    int64_t seconds;
    int32_t nanoseconds;
  } time = {ms / 1000, ms % 1000 * 1000000};
  clock_nanosleep(MONOTONIC, 0, &time, 0);
}
static enum answer wait_at(_Atomic int32_t *word, int32_t expected, int ms) {
  return futex_wait32(word, expected, ms < 0 ? FOREVER : ms * (int64_t)1000000);
}
static int wake_at(_Atomic int32_t *word, int most) { return futex_wake(word, most); }
static void checkpoint(void) { next_signal(0, LOOK_FOR_FATAL); }
_Noreturn static void leave(int status) { proc_exit(status); }

/* `PROGRAM JOB [ARGUMENT]`, by its path or as one of the commands of this folder. */
void _start(void) {
  static char bytes[1000];
  static char *args[8];
  size_t count, size;
  args_sizes_get(&count, &size);
  if (count < 2 || count > 7 || size > sizeof bytes) proc_exit(2);
  args_get(args, bytes);
  struct line path = {.length = 0};
  if (args[0][0] != '/') add(&path, "/tests/memory-groups/");
  add(&path, args[0]);
  memcpy(own_path, path.text, path.length);
  uint32_t argument = 0;
  for (const char *digit = count > 2 ? args[2] : ""; *digit; digit++) argument = argument * 10 + (*digit - '0');
  proc_exit(run_job(args[1], argument));
}

#else
#include <errno.h>
#include <linux/futex.h>
#include <sched.h>
#include <signal.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

struct start {
  const char *job;
  uintptr_t argument;
};
static void write_all(const char *text, size_t length) {
  if (write(1, text, length) < 0) _exit(1);
}
static int runs(void *start) {
  struct start *what = start;
  _exit(run_job(what->job, what->argument));
}
static int start_member(const char *job, uintptr_t argument) {
  enum { STACK = 1 << 18 };
  char *stack = mmap(0, STACK, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  struct start *what = (struct start *)stack;
  *what = (struct start){job, argument};
  return clone(runs, stack + STACK, CLONE_VM | SIGCHLD, what);
}
static int start_stranger(const char *job, uintptr_t argument) {
  int pid = fork();
  if (pid == 0) _exit(run_job(job, argument));
  return pid;
}
static int ended(int pid) {
  int status;
  if (waitpid(pid, &status, 0) < 0) return -errno;
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
static void send(int pid, int signal) { kill(pid, signal); }
static void rest(int ms) { nanosleep(&(struct timespec){ms / 1000, ms % 1000 * 1000000}, 0); }
static enum answer wait_at(_Atomic int32_t *word, int32_t expected, int ms) {
  struct timespec time = {ms / 1000, ms % 1000 * 1000000};
  if (syscall(SYS_futex, word, FUTEX_WAIT_PRIVATE, expected, ms < 0 ? 0 : &time) == 0) return WOKEN;
  return errno == EAGAIN ? OTHER_VALUE : TIME_IS_OVER;
}
static int wake_at(_Atomic int32_t *word, int most) { return syscall(SYS_futex, word, FUTEX_WAKE_PRIVATE, most); }
static void checkpoint(void) {}
_Noreturn static void leave(int status) { _exit(status); }

int main(int count, char **args) { return count > 1 ? run_job(args[1], count > 2 ? strtoul(args[2], 0, 10) : 0) : 2; }
#endif
