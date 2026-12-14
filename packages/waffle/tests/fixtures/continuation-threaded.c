// The Linux and Preview 1 builds run the same post-fork checks. Only the
// Waffle build tests the defined fallback for a returning child routine.
#define _GNU_SOURCE
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <setjmp.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include "libc-fixture.h"

static const char *scenario;
static char *program;
static _Thread_local int local = 17;
static int initialized;
static atomic_int ready, finish;
static pthread_key_t key;
static atomic_int destructors, concurrent;
static int detached_done[2];
static pid_t original;
static int child_status = 37;

__attribute__((constructor)) static void init(void) { ++initialized; }
static int is(const char *name) { return !strcmp(name, scenario); }

static void reap(pid_t pid) {
  int status = 0;
  check(pid > 0 && waitpid(pid, &status, 0) == pid, "wait for child");
  if (!WIFEXITED(status) || WEXITSTATUS(status) != child_status) {
    say("unexpected status %d\n", status);
    _exit(1);
  }
}

static pthread_t create(void *(*fn)(void *), void *arg) {
  pthread_t id;
  int rc = pthread_create(&id, NULL, fn, arg);
  if (rc) {
    say("pthread_create returned %d\n", rc);
    _exit(1);
  }
  return id;
}

static void join(pthread_t id, void *expected) {
  void *value = NULL;
  check(!pthread_join(id, &value) && value == expected, "pthread result");
}

static void *identity(void *arg) {
  check(local == 17, "new thread TLS");
  return arg;
}

static void *busy(void *arg) {
  FILE *stream = fopen("stream", "w");
  check(stream != NULL, "open stream");
  do {
    char *cwd = getcwd(NULL, 0);
    check(cwd && *cwd == '/', "cwd allocation");
    free(cwd);
    int fd = open(".", O_RDONLY | O_DIRECTORY);
    check(fd >= 0 && !close(fd), "preopen");
    check(fputs("x", stream) >= 0, "stdio");
    struct sigaction current;
    check(!sigaction(SIGUSR1, NULL, &current), "signal table");
    atomic_store(&ready, 1);
  } while (!atomic_load(&finish));
  check(!fclose(stream), "close stream");
  return arg;
}

static void *waiting(void *arg) {
  atomic_store(&ready, 1);
  while (!atomic_load(&finish)) sched_yield();
  return arg;
}

// Keep the new image live through the cut, so the test does not race the
// legitimate EAGAIN window between retirement and physical stop.
static void *creator(void *arg) {
  atomic_store(&ready, 1);
  join(create(waiting, arg), arg);
  return arg;
}

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t cond = PTHREAD_COND_INITIALIZER;
static void *sleeper(void *arg) {
  check(!pthread_mutex_lock(&mutex), "peer lock");
  atomic_store(&ready, 1);
  while (!atomic_load(&finish))
    check(!pthread_cond_wait(&cond, &mutex), "futex wait");
  check(!pthread_mutex_unlock(&mutex), "peer unlock");
  return arg;
}

static volatile sig_atomic_t received;
static void count_signal(int sig) { received += sig == SIGUSR1; }

static void cleanup(void *arg) {
  if (getpid() != original || arg != &key) _exit(61);
  atomic_fetch_add(&destructors, 1);
  if (is("detached") && write(detached_done[1], "d", 1) != 1) _exit(71);
}

static void exiting(void) {
  if (getpid() != original) _exit(62);
}

static void verify_mask(int block) {
  sigset_t set;
  check(!sigprocmask(SIG_BLOCK, NULL, &set), "query caller mask");
  check(sigismember(&set, SIGPIPE) == block && !sigismember(&set, SIGUSR1) &&
        !sigismember(&set, SIGINT) && !sigismember(&set, SIGTERM), "inherited mask");
}

static void change_mask(int block) {
  sigset_t set;
  sigemptyset(&set);
  if (block) sigaddset(&set, SIGPIPE);
  check(!pthread_sigmask(SIG_SETMASK, &set, NULL), "set mask");
}

#include "continuation-threaded-git.h"

static int order, escape;
static jmp_buf jump;
static void prepare_a(void) { order = order * 10 + 1; }
static void prepare_b(void) {
  if (escape) {
    escape = 0;
    longjmp(jump, 1);
  }
#ifdef __wasi__
  check(fork() == -1 && errno == EDEADLK, "recursive fork");
#endif
  order = order * 10 + 2;
}
static void parent_a(void) { order = order * 10 + 3; }
static void parent_b(void) { order = order * 10 + 4; }
static void child_a(void) { order = order * 10 + 5; }
static void child_b(void) { order = order * 10 + 6; }

static void hooks(void) {
  check(!pthread_atfork(prepare_a, parent_a, child_a), "register a");
  check(!pthread_atfork(prepare_b, parent_b, child_b), "register b");
#ifdef __wasi__
  escape = 1;
  if (!setjmp(jump)) {
    fork();
    _exit(63);
  }
#endif
  pid_t pid = fork();
  if (!pid) _exit(order == 2156 ? child_status : 64);
  check(order == 2134, "parent order");
  reap(pid);
}

static int do_fork(void) {
  check(local == 17, "initial TLS");
  local = 71;
#ifdef __wasi__
  size_t page = __builtin_wasm_memory_grow(0, 1);
  check(page != (size_t)-1, "grow");
  volatile unsigned char *tail = (unsigned char *)(page * 65536);
  *tail = 91;
#endif
  pid_t pid = fork();
  if (is("no-room") || is("rollback")) {
    int expected = is("rollback") ? EAGAIN : ENOMEM;
    check(pid == -1 && errno == expected, "restore refusal");
    return 0;
  }
  check(pid >= 0, "fork");
  check(local == 71 && initialized == 1, "restored stack, TLS and initializer");
#ifdef __wasi__
  check(*tail == 91, "last page");
  if (!pid) *tail = 11;
#endif
  if (!pid) {
    if (getpid() == original || getppid() != original) _exit(65);
    if (is("return-failed") || is("restricted")) {
      execl("/missing", "/missing", (char *)NULL);
      if (errno != ENOENT) _exit(66);
    }
    if (is("restricted")) {
      pthread_t refused;
      if (!pthread_create(&refused, NULL, identity, NULL)) _exit(67);
      if (fork() != -1 || errno != ENOSYS) _exit(68);
      execl(program, program, "replaced", (char *)NULL);
      _exit(69);
    }
    if (is("return") || is("return-failed")) return 1;
    if (is("pending") || is("deferred")) {
      sigset_t mask;
      if (received || sigpending(&mask) || sigismember(&mask, SIGUSR1)) _exit(70);
    }
    _exit(child_status);
  }
  reap(pid);
#ifdef __wasi__
  check(*tail == 91, "independent backing");
#endif
  return 0;
}

static int (*volatile callback)(void) = do_fork;

static void *caller(void *arg) {
  check(!pthread_setspecific(key, &key), "install TSD");
  if (is("filter") || is("filter-pipe")) {
    git_command();
    return arg;
  }
  if (is("pthread-direct")) do_fork();
  else if (callback()) return &key;
  return arg;
}

static void *nested_creator(void *arg) {
  change_mask(is("filter-pipe"));
  join(create(caller, arg), arg);
  return arg;
}

static void detached(void) {
  check(!pipe(detached_done), "detached handshake");
  pthread_attr_t attr;
  check(!pthread_attr_init(&attr) && !pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED), "detached attribute");
  pthread_t id;
  check(!pthread_create(&id, &attr, caller, &original), "detached caller");
  char c;
  check(read(detached_done[0], &c, 1) == 1 && c == 'd', "detached destructor");
  check(!pthread_attr_destroy(&attr) && !close(detached_done[0]) && !close(detached_done[1]), "detached release");
}

static void secondary(void) {
  sigset_t blocked;
  sigemptyset(&blocked);
  sigaddset(&blocked, SIGUSR1);
  if (is("pending")) {
    check(signal(SIGUSR1, count_signal) != SIG_ERR, "install handler");
    check(!sigprocmask(SIG_BLOCK, &blocked, NULL) && !kill(original, SIGUSR1), "pending main");
  }
  check(!pthread_key_create(&key, cleanup) && !atexit(exiting), "cleanup registration");
  if (is("return") || is("return-failed")) {
    child_status = 0;
    check(fputs("buffered ", stdout) >= 0, "buffer parent output");
  }
  if (is("filter") || is("filter-pipe")) {
    change_mask(!is("filter-pipe"));
    join(create(nested_creator, &original), &original);
    verify_mask(!is("filter-pipe"));
  } else if (is("detached")) {
    detached();
  } else {
    join(create(caller, &original), &original);
  }
  if (is("pending")) {
    check(!received && !sigprocmask(SIG_UNBLOCK, &blocked, NULL), "unblock main");
    check(received == 1, "main received own signal");
  }
  check(atomic_load(&destructors) == 1, "only parent TSD cleanup");
  check(!pthread_key_delete(key) && !fflush(stdout), "parent cleanup");
}

static void *compete(void *arg) {
  atomic_fetch_add(&concurrent, 1);
  while (atomic_load(&concurrent) < 2) sched_yield();
  pid_t child = fork();
  if (!child) _exit(child_status);
  reap(child);
  atomic_fetch_add(&concurrent, 1);
  while (atomic_load(&concurrent) < 4) sched_yield();
  return arg;
}

static void primary(void) {
  void *(*peer)(void *) = waiting;
  if (is("contention")) peer = busy;
  if (is("creation")) peer = creator;
  if (is("futex")) peer = sleeper;
  if (is("deferred")) check(signal(SIGUSR1, count_signal) != SIG_ERR, "handler");
  pthread_t id = create(peer, &original);
  while (!atomic_load(&ready)) sched_yield();
  if (is("futex")) check(!pthread_mutex_lock(&mutex), "waiter released mutex");
  if (is("handlers")) hooks();
  else if (is("main-indirect")) callback();
  else do_fork();
  if (is("deferred")) check(received == 1, "deferred handler after reserve");
  atomic_store(&finish, 1);
  if (is("futex")) {
    check(!pthread_cond_signal(&cond), "wake");
    check(!pthread_mutex_unlock(&mutex), "main unlock");
  }
  join(id, &original);
}

int main(int argc, char **argv) {
  check(argc == 2 || (argc == 3 && !strcmp(argv[2], "./script")), "case");
  program = argv[0];
  original = getpid();
  scenario = argv[1];
  if (is("replaced")) {
    pthread_t peer = create(waiting, &key);
    while (!atomic_load(&ready)) sched_yield();
    pid_t next = fork();
    if (next == 0) _exit(child_status);
    reap(next);
    atomic_store(&finish, 1);
    join(peer, &key);
    return child_status;
  }
  if (is("index-pack") || is("index-pack-pipe")) return git_successor();
  if (is("compete")) {
    pthread_t other = create(compete, &key);
    compete(NULL);
    join(other, &key);
  } else if (is("demux") || is("demux-pipe")) demux();
  else if (is("detached") || is("pending") || is("rollback") || is("pthread-direct") || is("pthread-indirect") || is("filter") ||
           is("filter-pipe") || is("return") || is("return-failed") || is("restricted"))
    secondary();
  else primary();
  say("%s ok\n", scenario);
  return 0;
}
