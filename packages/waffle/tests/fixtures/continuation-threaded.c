// The Linux and Preview 1 builds run the same post-fork checks. Only the
// Waffle build tests the defined fallback for a returning child routine.
#define _GNU_SOURCE
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <semaphore.h>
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
enum { explicit_status = 37, SEMAPHORE_FORKS = 8 };
static int child_status = explicit_status;

__attribute__((constructor)) static void init(void) { ++initialized; }
static int is(const char *name) { return !strcmp(name, scenario); }
static int starts(const char *prefix) { return !strncmp(scenario, prefix, strlen(prefix)); }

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

// Race creation with fork and keep the new image alive through the cut.
static void *creator(void *arg) {
  atomic_store(&ready, 1);
  join(create(waiting, arg), arg);
  return arg;
}

// Takes libc's lock of named semaphores again and again, so a fork that did not hold it would
// soon give a child a locked one.
static void *opener(void *arg) {
  char name[64];
  snprintf(name, sizeof name, "/waffle-threaded-%d", (int)getpid());
  do {
    sem_t *sem = sem_open(name, O_CREAT, 0600, 0);
    check(sem != SEM_FAILED && !sem_close(sem), "open and close");
    atomic_store(&ready, 1);
  } while (!atomic_load(&finish));
  check(!sem_unlink(name), "unlink");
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
#include "continuation-threaded-exec.h"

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

// A thread with a cancel pending forks while cancellation is disabled. Waffle's child thread
// starts without the request; on both systems it can cancel itself, which exits the child with
// status 0, and the parent's thread acts at its next point.
static atomic_int cancel_sent;

static void cancel_child(void) {
#ifdef __wasi__
  check(!pthread_setcancelstate(PTHREAD_CANCEL_ENABLE, NULL), "child enable");
  pthread_testcancel();
  check(!pthread_setcancelstate(PTHREAD_CANCEL_DISABLE, NULL), "child disable");
#endif
  check(!pthread_cancel(pthread_self()), "child self-cancel");
  check(!pthread_setcancelstate(PTHREAD_CANCEL_ENABLE, NULL), "child enable");
  pthread_testcancel();
  _exit(76);
}

static void *cancel_caller(void *arg) {
  check(!pthread_setcancelstate(PTHREAD_CANCEL_DISABLE, NULL), "disable");
  atomic_store(&ready, 1);
  while (!atomic_load(&cancel_sent)) sched_yield();
  pid_t pid = fork();
  check(pid >= 0, "fork");
  if (!pid) cancel_child();
  reap(pid);
  check(!pthread_setcancelstate(PTHREAD_CANCEL_ENABLE, NULL), "enable");
  pthread_testcancel();
  return arg;
}

static void cancel_fork(void) {
  child_status = 0;
  pthread_t id = create(cancel_caller, &original);
  while (!atomic_load(&ready)) sched_yield();
  check(!pthread_cancel(id), "cancel");
  atomic_store(&cancel_sent, 1);
  join(id, PTHREAD_CANCELED);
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

// Each child uses the parent's semaphore. Only the Waffle build also opens and closes one there:
// glibc's fork leaves the lock of sem_open as the peer had it, and the child can hang.
static void share_semaphores(void) {
  char name[64];
  snprintf(name, sizeof name, "/waffle-shared-%d", (int)getpid());
  sem_t *shared = sem_open(name, O_CREAT | O_EXCL, 0600, 0);
  check(shared != SEM_FAILED, "create shared");
  for (int forks = 0; forks < SEMAPHORE_FORKS; forks++) {
    pid_t pid = fork();
    if (!pid) {
#ifdef __wasm__
      check(sem_open(name, 0) == shared && !sem_close(shared), "child open");
#endif
      check(!sem_post(shared), "child post");
      _exit(child_status);
    }
    check(!sem_wait(shared), "wait for child");
    reap(pid);
  }
  check(!sem_close(shared) && !sem_unlink(name), "close shared");
}

enum { TABLE_END = 4096, FIRST_CLOEXEC = TABLE_END - 2000 };

static void full_table(void) {
  int file = open("table", O_RDWR | O_CREAT | O_TRUNC, 0600);
  check(file >= 0 && file < FIRST_CLOEXEC, "open table file");
  for (int fd = file + 1; fd < FIRST_CLOEXEC; fd++)
    check(dup2(file, fd) == fd, "duplicate file");
  for (int fd = FIRST_CLOEXEC; fd < TABLE_END; fd++)
    check(fcntl(file, F_DUPFD_CLOEXEC, fd) == fd, "duplicate close-on-exec file");
  pid_t pid = fork();
  if (!pid) {
    for (int fd = file; fd < TABLE_END; fd++) {
      int flags = fd < FIRST_CLOEXEC ? 0 : FD_CLOEXEC;
      if (fcntl(fd, F_GETFD) != flags) _exit(71);
    }
    if (write(TABLE_END - 1, "x", 1) != 1) _exit(72);
    for (int fd = file + 1; fd < FIRST_CLOEXEC; fd++)
      if (close(fd)) _exit(73);
    execl(program, program, "after-table", (char *)NULL);
    _exit(74);
  }
  reap(pid);
  check((lseek)(file, 0, SEEK_CUR) == 1, "fork shares file offset");
  check(fcntl(TABLE_END - 1, F_GETFD) == FD_CLOEXEC, "parent keeps last alias");
}

static void primary(void) {
  void *(*peer)(void *) = waiting;
  if (is("contention")) peer = busy;
  if (is("creation")) peer = creator;
  if (is("futex")) peer = sleeper;
  if (is("semaphores")) peer = opener;
  if (is("deferred")) check(signal(SIGUSR1, count_signal) != SIG_ERR, "handler");
  pthread_t id = create(peer, &original);
  while (!atomic_load(&ready)) sched_yield();
  if (is("futex")) check(!pthread_mutex_lock(&mutex), "waiter released mutex");
  if (is("handlers")) hooks();
  else if (is("main-indirect")) callback();
  else if (is("semaphores")) share_semaphores();
  else if (is("full-table")) full_table();
  else do_fork();
  if (is("deferred")) check(received == 1, "deferred handler after reserve");
  atomic_store(&finish, 1);
  if (is("futex")) {
    check(!pthread_cond_signal(&cond), "wake");
    check(!pthread_mutex_unlock(&mutex), "main unlock");
  }
  join(id, &original);
}

// Portable cases exit in the parent after rewind. The child fallback and the
// abandoned prepare callback are Waffle-specific.
static int cleanups, prepares, completions;
static pthread_t initial;
static void (*volatile explicit_exit)(void *) = pthread_exit;

static void prepare_exit(void) {
  if (++prepares == 1) pthread_exit(&original);
}

static void completed_fork(void) { ++completions; }

static void subsequent_fork(void) {
  pid_t pid = fork();
  if (!pid) _exit(explicit_status);
  child_status = explicit_status;
  reap(pid);
}

static void callback_fork(void) {
  pid_t pid = fork();
  if (!pid) {
    if (is("exit-cleanup-return") || is("exit-tsd-return")) return;
    pthread_exit(&key);
  }
  reap(pid);
}

static void exit_cleanup(void *arg) {
  if (getpid() != original || arg != &original || ++cleanups != 1) _exit(72);
  if (is("exit-prepare")) subsequent_fork();
  if (is("exit-cleanup") || is("exit-cleanup-return")) callback_fork();
}

static void exit_destructor(void *arg) {
  cleanup(arg);
  if (is("exit-tsd") || is("exit-tsd-return")) callback_fork();
}

static void exit_fork(void) {
  pid_t pid = fork();
  if (is("exit-prepare")) _exit(73);
  if (is("exit-refused")) {
    check(pid == -1 && errno == ENOMEM, "refused before exit");
    return;
  }
  if (!pid) {
    if (is("exit-failed")) {
      execl("/missing", "/missing", (char *)NULL);
      if (errno != ENOENT) _exit(74);
    }
    if (!child_status) pthread_exit(&key);
    _exit(explicit_status);
  }
  reap(pid);
}

static void (*volatile fork_callback)(void) = exit_fork;

__attribute__((noinline)) static void indirect_exit(void) {
  jmp_buf frame;
  if (!setjmp(frame)) {
    fork_callback();
    longjmp(frame, 1);
  }
  explicit_exit(&original);
}

static void *exit_caller(void *arg) {
  check(!pthread_setspecific(key, &key), "exit TSD");
  pthread_cleanup_push(exit_cleanup, arg);
  if (is("exit-indirect") || is("exit-main-indirect")) indirect_exit();
  if (!starts("exit-cleanup") && !starts("exit-tsd"))
    exit_fork();
  pthread_exit(arg);
  pthread_cleanup_pop(0);
  return NULL;
}

static void verify_exit(pthread_t id) {
  join(id, &original);
  check(cleanups == 1 && atomic_load(&destructors) == 1, "one parent cleanup and destructor");
  if (is("exit-prepare"))
    check(prepares == 2 && completions == 1, "only cleanup fork completed");
  if (!is("exit-refused")) subsequent_fork();
  check(!pthread_key_delete(key) && !fflush(stdout), "flush only parent");
}

static void *join_initial(void *arg) {
  verify_exit(initial);
  say("%s ok\n", scenario);
  return arg;
}

static void explicit_exits(void) {
  check(!pthread_key_create(&key, exit_destructor) && !atexit(exiting), "exit callbacks");
  if (is("exit-prepare"))
    check(!pthread_atfork(prepare_exit, completed_fork, NULL), "exit in prepare");
  if (is("exit-child") || is("exit-main-child") || is("exit-failed") ||
      starts("exit-cleanup") || starts("exit-tsd")) {
    child_status = 0;
    check(fputs("buffered ", stdout) >= 0, "poison copied buffer");
  }
  if (starts("exit-main-")) {
    initial = pthread_self();
    create(join_initial, NULL);
    exit_caller(&original);
    _exit(75);
  }
  verify_exit(create(exit_caller, &original));
}

int main(int argc, char **argv) {
  if (argc == 2 && !strcmp(argv[0], later)) return exec_arrived(argv[1]);
  check(argc == 2 || (argc == 3 && !strcmp(argv[2], "./script")), "case");
  program = argv[0];
  original = getpid();
  scenario = argv[1];
  if (is("after-table")) {
    for (int fd = FIRST_CLOEXEC; fd < TABLE_END; fd++)
      if (fcntl(fd, F_GETFD) != -1 || errno != EBADF) return 75;
    return child_status;
  }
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
  if (starts("exec-wait-")) return exec_waits();
  if (starts("exit-")) explicit_exits();
  else if (is("compete")) {
    pthread_t other = create(compete, &key);
    compete(NULL);
    join(other, &key);
  } else if (is("demux") || is("demux-pipe")) demux();
  else if (is("cancel")) cancel_fork();
  else if (is("detached") || is("pending") || is("rollback") || is("pthread-direct") || is("pthread-indirect") || is("filter") ||
           is("filter-pipe") || is("return") || is("return-failed") || is("restricted"))
    secondary();
  else primary();
  say("%s ok\n", scenario);
  return 0;
}
