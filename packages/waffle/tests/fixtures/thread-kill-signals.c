// Thread-directed signals on secondary threads, compared with Linux.
//
// The main thread sends each signal to one worker thread: with pthread_kill natively, and with
// runtime_proc.thread_kill under Waffle, whose libc has no pthread_kill yet. Every line is what
// the worker or the main thread observed. A send can land before the worker enters its wait, so
// a wait that should end in EINTR is sent to again until it returns, and a wait that should
// resume is released only after the handler ran: no line depends on timing.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <spawn.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

#ifdef __wasi__
__attribute__((import_module("runtime_proc"), import_name("thread_kill"))) int32_t
waffle_thread_kill(int32_t local, int32_t sig);
__attribute__((import_module("runtime_proc"), import_name("thread_id_of"))) int32_t
waffle_thread_id_of(int32_t local);
#endif

enum state { STARTING, READY, SENT, DONE };
enum { MAIN_LOCAL = 1, LOCAL_LIMIT = 4096, SEND_ROUNDS = 200, HANG_MS = 20000 };

struct worker {
  pthread_t thread;
  atomic_int tid;
  atomic_int state;
  int local;
  int fds[2];
  pid_t child;
  int (*wait)(struct worker *);
  int result;
  int error;
};

static const char *self_path;
static pthread_t main_thread;
static atomic_int handled;
static atomic_int on_target;
static atomic_int last_signo;
static atomic_int last_code;
static atomic_int last_pid;
static pthread_t target;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static int released;

static void fail(const char *what, int code) {
  printf("FAIL %s: %d\n", what, code);
  fflush(stdout);
  exit(1);
}

static void check(const char *what, int code) {
  if (code != 0) fail(what, code);
}

static void sleep_ms(long ms) {
  struct timespec delay = {ms / 1000, (ms % 1000) * 1000000L};
  while (nanosleep(&delay, &delay) != 0 && errno == EINTR) {
  }
}

static void await_state(struct worker *w, int wanted) {
  for (int waited = 0; atomic_load(&w->state) < wanted; waited++) {
    if (waited > HANG_MS) fail("await state", wanted);
    sleep_ms(1);
  }
}

static int await_handled(int wanted) {
  for (int waited = 0; atomic_load(&handled) < wanted; waited++) {
    if (waited > HANG_MS) return 0;
    sleep_ms(1);
  }
  return 1;
}

static void on_signal(int sig, siginfo_t *info, void *context) {
  (void)context;
  atomic_fetch_add(&handled, 1);
  if (pthread_equal(pthread_self(), target)) atomic_fetch_add(&on_target, 1);
  atomic_store(&last_signo, info->si_signo == sig ? sig : -1);
  atomic_store(&last_code, info->si_code);
  atomic_store(&last_pid, info->si_pid);
}

static void install(int sig, int flags) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_sigaction = on_signal;
  action.sa_flags = SA_SIGINFO | flags;
  sigemptyset(&action.sa_mask);
  check("sigaction", sigaction(sig, &action, NULL));
}

static void dispose(int sig, void (*handler)(int)) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_handler = handler;
  sigemptyset(&action.sa_mask);
  check("sigaction", sigaction(sig, &action, NULL));
}

static void mask(int how, int sig) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, sig);
  check("pthread_sigmask", pthread_sigmask(how, &set, NULL));
}

static const char *yes(int value) {
  return value ? "yes" : "no";
}

static const char *pending_names(void) {
  static char text[64];
  sigset_t set;
  check("sigpending", sigpending(&set));
  text[0] = 0;
  if (sigismember(&set, SIGUSR1)) strcat(text, " USR1");
  if (sigismember(&set, SIGUSR2)) strcat(text, " USR2");
  if (sigismember(&set, SIGTERM)) strcat(text, " TERM");
  return text[0] ? text + 1 : "-";
}

static const char *error_name(int error) {
  if (error == 0) return "0";
  if (error == EINTR) return "EINTR";
  if (error == EINVAL) return "EINVAL";
  if (error == ESRCH) return "ESRCH";
  static char text[16];
  snprintf(text, sizeof text, "errno %d", error);
  return text;
}

#ifdef __wasi__
static int local_of(pid_t tid) {
  for (int local = MAIN_LOCAL + 1; local < LOCAL_LIMIT; local++)
    if (waffle_thread_id_of(local) == tid) return local;
  fail("local id", tid);
  return 0;
}
#endif

/** pthread_kill: the result is an error number, as pthread_kill returns it. */
static int send_to(struct worker *w, int sig) {
#ifdef __wasi__
  int32_t result = waffle_thread_kill(w->local, sig);
  return result < 0 ? -result : 0;
#else
  return pthread_kill(w->thread, sig);
#endif
}

/** pthread_kill to the main thread. */
static int send_to_main(int sig) {
#ifdef __wasi__
  int32_t result = waffle_thread_kill(MAIN_LOCAL, sig);
  return result < 0 ? -result : 0;
#else
  return pthread_kill(main_thread, sig);
#endif
}

static void *run_worker(void *arg) {
  struct worker *w = arg;
  // Created with main's mask; SIGUSR2 stays blocked until a case unblocks it.
  mask(SIG_UNBLOCK, SIGUSR1);
  atomic_store(&w->tid, gettid());
  w->result = w->wait(w);
  w->error = w->result < 0 ? errno : 0;
  atomic_store(&w->state, DONE);
  return NULL;
}

static void start(struct worker *w, int (*wait)(struct worker *), void (*setup)(struct worker *)) {
  memset(w, 0, sizeof *w);
  w->fds[0] = w->fds[1] = -1;
  if (setup) setup(w);
  w->wait = wait;
  atomic_store(&handled, 0);
  atomic_store(&on_target, 0);
  pthread_mutex_lock(&lock);
  released = 0;
  pthread_mutex_unlock(&lock);
  check("pthread_create", pthread_create(&w->thread, NULL, run_worker, w));
  target = w->thread;
  while (atomic_load(&w->tid) == 0) sched_yield();
#ifdef __wasi__
  w->local = local_of(atomic_load(&w->tid));
#endif
}

static void finish(struct worker *w) {
  check("pthread_join", pthread_join(w->thread, NULL));
  if (w->fds[0] >= 0) close(w->fds[0]);
  if (w->fds[1] >= 0) close(w->fds[1]);
}

/** Send `sig` until the worker's wait returns. */
static void send_until_done(struct worker *w, int sig) {
  for (int round = 0; atomic_load(&w->state) != DONE; round++) {
    if (round > SEND_ROUNDS) fail("wait never returned", round);
    check("send", send_to(w, sig));
    for (int waited = 0; waited < 100 && atomic_load(&w->state) != DONE; waited++) sleep_ms(1);
  }
}

static void release_condition(void) {
  pthread_mutex_lock(&lock);
  released = 1;
  pthread_cond_broadcast(&changed);
  pthread_mutex_unlock(&lock);
}

// Waits a worker blocks in, each entered after it reports READY. The worker waits on fds[0]; the
// main thread releases it through fds[1].

static void open_pipe(struct worker *w) {
  if (pipe2(w->fds, O_CLOEXEC) != 0) fail("pipe2", errno);
}

static void open_socketpair(struct worker *w) {
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, w->fds) != 0) fail("socketpair", errno);
}

/** An abstract Unix socket name of this process's own. */
static socklen_t listener_address(struct sockaddr_un *address) {
  memset(address, 0, sizeof *address);
  address->sun_family = AF_UNIX;
  int length = snprintf(address->sun_path + 1, sizeof address->sun_path - 1, "tk-%d", getpid());
  return (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + length);
}

static void open_listener(struct worker *w) {
  struct sockaddr_un address;
  socklen_t length = listener_address(&address);
  w->fds[0] = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (w->fds[0] < 0) fail("socket", errno);
  check("bind", bind(w->fds[0], (struct sockaddr *)&address, length));
  check("listen", listen(w->fds[0], 1));
}

/** A pseudo-terminal: the worker reads its peer in canonical mode, the main thread its master. */
static void open_terminal(struct worker *w) {
  w->fds[1] = posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
  if (w->fds[1] < 0) fail("posix_openpt", errno);
  check("grantpt", grantpt(w->fds[1]));
  check("unlockpt", unlockpt(w->fds[1]));
  w->fds[0] = open(ptsname(w->fds[1]), O_RDWR | O_NOCTTY | O_CLOEXEC);
  if (w->fds[0] < 0) fail("open peer", errno);
}

static const char *lock_path(void) {
  static char path[256];
  const char *directory = getenv("TMPDIR");
  snprintf(path, sizeof path, "%s/thread-kill-signals-%d.lock",
           directory && *directory ? directory : "/tmp", getpid());
  return path;
}

/** Two opens of one file: the main thread locks its own, and the worker waits for the lock. */
static void open_lock(struct worker *w) {
  w->fds[1] = open(lock_path(), O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  if (w->fds[1] < 0) fail("open lock", errno);
  check("flock", flock(w->fds[1], LOCK_EX));
  w->fds[0] = open(lock_path(), O_RDWR | O_CLOEXEC);
  if (w->fds[0] < 0) fail("open lock", errno);
}

static int wait_read(struct worker *w) {
  char byte;
  atomic_store(&w->state, READY);
  return (int)read(w->fds[0], &byte, 1);
}

static int wait_poll(struct worker *w) {
  struct pollfd entry = {.fd = w->fds[0], .events = POLLIN};
  atomic_store(&w->state, READY);
  return poll(&entry, 1, -1);
}

static int wait_nanosleep(struct worker *w) {
  struct timespec delay = {60, 0};
  atomic_store(&w->state, READY);
  return nanosleep(&delay, &delay);
}

static int wait_clock_nanosleep(struct worker *w) {
  struct timespec delay = {60, 0};
  atomic_store(&w->state, READY);
  int error = clock_nanosleep(CLOCK_MONOTONIC, 0, &delay, &delay);
  errno = error;
  return error == 0 ? 0 : -1;
}

static int wait_epoll(struct worker *w) {
  struct epoll_event event;
  w->fds[1] = epoll_create1(EPOLL_CLOEXEC);
  if (w->fds[1] < 0) fail("epoll_create1", errno);
  atomic_store(&w->state, READY);
  return epoll_wait(w->fds[1], &event, 1, -1);
}

static int wait_accept(struct worker *w) {
  atomic_store(&w->state, READY);
  int connection = accept(w->fds[0], NULL, NULL);
  if (connection < 0) return -1;
  close(connection);
  return 0;
}

static int wait_recvmsg(struct worker *w) {
  char byte;
  struct iovec part = {&byte, 1};
  struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1};
  atomic_store(&w->state, READY);
  return (int)recvmsg(w->fds[0], &message, 0);
}

static int wait_terminal(struct worker *w) {
  char line[8];
  atomic_store(&w->state, READY);
  return (int)read(w->fds[0], line, sizeof line);
}

static int wait_flock(struct worker *w) {
  atomic_store(&w->state, READY);
  return flock(w->fds[0], LOCK_EX);
}

static int wait_condition(struct worker *w) {
  pthread_mutex_lock(&lock);
  atomic_store(&w->state, READY);
  int result = 0;
  while (!released && result == 0) result = pthread_cond_wait(&changed, &lock);
  pthread_mutex_unlock(&lock);
  return result == 0 ? 0 : -1;
}

static int wait_pause(struct worker *w) {
  atomic_store(&w->state, READY);
  return pause();
}

static int wait_sigsuspend(struct worker *w) {
  // Blocked until sigsuspend swaps in the empty mask, so the send cannot land too early.
  mask(SIG_BLOCK, SIGUSR1);
  sigset_t empty;
  sigemptyset(&empty);
  atomic_store(&w->state, READY);
  int result = sigsuspend(&empty);
  mask(SIG_UNBLOCK, SIGUSR1);
  return result;
}

/** A child that exits once its standard input reaches end of file. */
static int wait_child(struct worker *w) {
  int fds[2];
  if (pipe2(fds, O_CLOEXEC) != 0) fail("pipe2", errno);
  w->fds[0] = fds[0];
  posix_spawn_file_actions_t actions;
  check("file actions", posix_spawn_file_actions_init(&actions));
  check("dup2 action", posix_spawn_file_actions_adddup2(&actions, fds[0], STDIN_FILENO));
  char *argv[] = {(char *)self_path, "hold", NULL};
  check("posix_spawn", posix_spawn(&w->child, self_path, &actions, NULL, argv, environ));
  check("file actions", posix_spawn_file_actions_destroy(&actions));
  w->fds[1] = fds[1];
  int status = 0;
  atomic_store(&w->state, READY);
  pid_t reaped = waitpid(w->child, &status, 0);
  if (reaped == w->child) return WIFEXITED(status) ? WEXITSTATUS(status) : -2;
  return -1;
}

/** Connect to the worker's listener. */
static void release_accept(struct worker *w) {
  struct sockaddr_un address;
  socklen_t length = listener_address(&address);
  w->fds[1] = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (w->fds[1] < 0) fail("socket", errno);
  check("connect", connect(w->fds[1], (struct sockaddr *)&address, length));
}

/**
 * End a wait the handler let resume: a byte, a line, a connection, the lock, the condition, or the
 * child's end of input.
 */
static void release(struct worker *w) {
  if (w->wait == wait_condition) {
    release_condition();
    return;
  }
  if (w->wait == wait_child) {
    close(w->fds[1]);
    w->fds[1] = -1;
    return;
  }
  if (w->wait == wait_accept) {
    release_accept(w);
    return;
  }
  if (w->wait == wait_flock) {
    check("unlock", flock(w->fds[1], LOCK_UN));
    return;
  }
  const char *input = w->wait == wait_terminal ? "x\n" : "x";
  ssize_t length = (ssize_t)strlen(input);
  if (write(w->fds[1], input, (size_t)length) != length) fail("write", errno);
}

/** What a wait needs open before its worker starts. */
static void (*setup_of(int (*wait)(struct worker *)))(struct worker *) {
  if (wait == wait_read || wait == wait_poll) return open_pipe;
  if (wait == wait_recvmsg) return open_socketpair;
  if (wait == wait_accept) return open_listener;
  if (wait == wait_terminal) return open_terminal;
  if (wait == wait_flock) return open_lock;
  return NULL;
}

/** Reap the held child of a wait the handler interrupted. */
static void reap_held(struct worker *w) {
  close(w->fds[1]);
  w->fds[1] = -1;
  int status = 0;
  if (waitpid(w->child, &status, 0) != w->child) fail("reap", errno);
}

/**
 * A worker blocks in `wait` and a handler runs on it. A wait that resumes after the handler is
 * still blocked until the main thread releases it; any other returns EINTR.
 */
static void interrupted(const char *name, int (*wait)(struct worker *), int flags, int resumes) {
  struct worker w;
  install(SIGUSR1, flags);
  start(&w, wait, setup_of(wait));
  await_state(&w, READY);
  const char *label = flags & SA_RESTART ? "SA_RESTART" : "plain";
  if (!resumes) {
    send_until_done(&w, SIGUSR1);
    if (wait == wait_child) reap_held(&w);
    finish(&w);
    if (wait == wait_flock) unlink(lock_path());
    printf("%s %s: result %d %s, handler on target %s\n", name, label, w.result,
           error_name(w.error), yes(atomic_load(&on_target) > 0));
    return;
  }
  check("send", send_to(&w, SIGUSR1));
  if (!await_handled(1)) fail("handler never ran", 0);
  sleep_ms(50);
  int waiting = atomic_load(&w.state) != DONE;
  if (waiting) release(&w);
  await_state(&w, DONE);
  if (wait == wait_child && w.result == -1) reap_held(&w);
  finish(&w);
  if (wait == wait_flock) unlink(lock_path());
  printf("%s %s: waiting after handler %s, result %d %s, handler on target %s\n", name, label,
         yes(waiting), w.result, error_name(w.error), yes(atomic_load(&on_target) > 0));
}

static int worker_idle(struct worker *w) {
  atomic_store(&w->state, READY);
  await_state(w, SENT);
  return 0;
}

static void siginfo_case(void) {
  struct worker w;
  install(SIGUSR1, 0);
  start(&w, wait_sigsuspend, NULL);
  await_state(&w, READY);
  check("send", send_to(&w, SIGUSR1));
  if (!await_handled(1)) fail("handler never ran", 0);
  await_state(&w, DONE);
  finish(&w);
  printf("siginfo: signo %s, code %s, pid self %s, on target %s\n",
         yes(atomic_load(&last_signo) == SIGUSR1),
         atomic_load(&last_code) == SI_TKILL ? "SI_TKILL" : "other",
         yes(atomic_load(&last_pid) == getpid()), yes(atomic_load(&on_target) == 1));
}

static int worker_send_main(struct worker *w) {
  atomic_store(&w->state, READY);
  await_state(w, SENT);
  return send_to_main(SIGUSR1);
}

/** A thread sends to the main thread, which takes it as sent by its own process with tgkill. */
static void main_siginfo_case(void) {
  struct worker w;
  install(SIGUSR1, 0);
  start(&w, worker_send_main, NULL);
  target = main_thread;
  await_state(&w, READY);
  sigset_t empty;
  sigemptyset(&empty);
  // SIGUSR1 stays blocked on the main thread until sigsuspend swaps in the empty mask.
  atomic_store(&w.state, SENT);
  int result = sigsuspend(&empty);
  int error = errno;
  await_state(&w, DONE);
  finish(&w);
  printf("main siginfo: send %s, sigsuspend %d %s, code %s, pid self %s, on main %s\n",
         error_name(w.result), result, error_name(error),
         atomic_load(&last_code) == SI_TKILL ? "SI_TKILL" : "other",
         yes(atomic_load(&last_pid) == getpid()), yes(atomic_load(&on_target) == 1));
}

static int worker_masked(struct worker *w) {
  // Still blocked from main; it waits in the thread until it unblocks it.
  atomic_store(&w->state, READY);
  while (atomic_load(&w->state) != SENT) sched_yield();
  int before = atomic_load(&handled);
  const char *pending = pending_names();
  mask(SIG_UNBLOCK, SIGUSR2);
  int after = atomic_load(&handled);
  // Nothing comes back: not after a mask round trip, a sleep or a yield.
  mask(SIG_BLOCK, SIGUSR2);
  mask(SIG_UNBLOCK, SIGUSR2);
  sleep_ms(20);
  sched_yield();
  printf("masked: pending %s, handler before unblock %s, handler before return %s, after %d, "
         "pending after %s\n",
         pending, yes(before > 0), yes(after == 1), atomic_load(&handled), pending_names());
  mask(SIG_BLOCK, SIGUSR2);
  return 0;
}

static void masked_case(void) {
  struct worker w;
  install(SIGUSR2, 0);
  start(&w, worker_masked, NULL);
  await_state(&w, READY);
  check("send", send_to(&w, SIGUSR2));
  atomic_store(&w.state, SENT);
  await_state(&w, DONE);
  finish(&w);
}

static int worker_ignored(struct worker *w) {
  mask(SIG_UNBLOCK, SIGUSR2);
  atomic_store(&w->state, READY);
  while (atomic_load(&w->state) != SENT) sched_yield();
  printf("ignored unblocked: pending %s\n", pending_names());
  mask(SIG_BLOCK, SIGUSR2);
  atomic_store(&w->state, READY);
  while (atomic_load(&w->state) != SENT) sched_yield();
  // Blocked signals are never ignored at send: it stays pending until it is unblocked.
  printf("ignored blocked: pending %s\n", pending_names());
  mask(SIG_UNBLOCK, SIGUSR2);
  printf("ignored blocked: after unblock pending %s\n", pending_names());
  mask(SIG_BLOCK, SIGUSR2);
  atomic_store(&w->state, READY);
  while (atomic_load(&w->state) != SENT) sched_yield();
  // A caught signal pending here is discarded when the process sets SIG_IGN.
  printf("caught blocked: pending %s\n", pending_names());
  atomic_store(&w->state, READY);
  while (atomic_load(&w->state) != SENT) sched_yield();
  printf("caught blocked: after SIG_IGN pending %s\n", pending_names());
  mask(SIG_UNBLOCK, SIGUSR2);
  mask(SIG_BLOCK, SIGUSR2);
  return 0;
}

static void ignored_case(void) {
  struct worker w;
  dispose(SIGUSR2, SIG_IGN);
  start(&w, worker_ignored, NULL);
  await_state(&w, READY);
  check("send", send_to(&w, SIGUSR2));
  atomic_store(&w.state, SENT);
  for (int step = 0; step < 3; step++) {
    while (atomic_load(&w.state) != READY) sched_yield();
    if (step == 1) install(SIGUSR2, 0);
    if (step == 2) dispose(SIGUSR2, SIG_IGN);
    if (step < 2) check("send", send_to(&w, SIGUSR2));
    atomic_store(&w.state, SENT);
  }
  await_state(&w, DONE);
  finish(&w);
  printf("ignored: handler ran %s\n", yes(atomic_load(&handled) > 0));
}

static int worker_pending(struct worker *w) {
  mask(SIG_BLOCK, SIGTERM);
  atomic_store(&w->state, READY);
  while (atomic_load(&w->state) != SENT) sched_yield();
  printf("sigpending thread: %s\n", pending_names());
  return 0;
}

/** sigpending is the thread's own pending signals and the process's, within its mask. */
static void pending_case(void) {
  struct worker w;
  install(SIGUSR2, 0);
  mask(SIG_BLOCK, SIGTERM);
  start(&w, worker_pending, NULL);
  await_state(&w, READY);
  check("kill", kill(getpid(), SIGTERM));
  check("send", send_to(&w, SIGUSR2));
  printf("sigpending main: %s\n", pending_names());
  atomic_store(&w.state, SENT);
  await_state(&w, DONE);
  finish(&w);
  dispose(SIGTERM, SIG_IGN);
  dispose(SIGTERM, SIG_DFL);
  mask(SIG_UNBLOCK, SIGTERM);
  dispose(SIGUSR2, SIG_IGN);
  printf("sigpending main after: %s\n", pending_names());
}

static void results_case(void) {
  struct worker w;
  start(&w, worker_idle, NULL);
  await_state(&w, READY);
  int probe = send_to(&w, 0);
  int high = send_to(&w, 65);
  int internal = send_to(&w, 32);
  atomic_store(&w.state, SENT);
  finish(&w);
  printf("results: probe %s, signal 65 %s, signal 32 %s\n", error_name(probe), error_name(high),
         error_name(internal));
}

static int worker_forever(struct worker *w) {
  mask(SIG_UNBLOCK, SIGTERM);
  atomic_store(&w->state, READY);
  for (;;) pause();
  return 0;
}

/** Child: a default action sent to one thread ends the process whatever main's mask holds. */
static int fatal_child(int sig) {
  struct worker w;
  mask(SIG_BLOCK, SIGTERM);
  start(&w, worker_forever, NULL);
  await_state(&w, READY);
  check("send", send_to(&w, sig));
  sleep_ms(HANG_MS);
  printf("survived %d\n", sig);
  return 1;
}

static void fatal_case(const char *mode, const char *name) {
  char *argv[] = {(char *)self_path, (char *)mode, NULL};
  pid_t pid;
  check("posix_spawn", posix_spawn(&pid, self_path, NULL, NULL, argv, environ));
  int status = 0;
  if (waitpid(pid, &status, 0) != pid) fail("waitpid", errno);
  if (WIFSIGNALED(status)) {
    printf("%s to a thread: process signaled %s\n", name,
           WTERMSIG(status) == SIGTERM ? "TERM" : WTERMSIG(status) == SIGKILL ? "KILL" : "other");
    return;
  }
  printf("%s to a thread: process status %d\n", name, status);
}

static int hold(void) {
  char byte;
  while (read(STDIN_FILENO, &byte, 1) > 0) {
  }
  return 0;
}

int main(int argc, char **argv) {
  self_path = argv[0];
  main_thread = pthread_self();
  if (argc > 1 && strcmp(argv[1], "hold") == 0) return hold();
  if (argc > 1 && strcmp(argv[1], "term") == 0) return fatal_child(SIGTERM);
  if (argc > 1 && strcmp(argv[1], "kill") == 0) return fatal_child(SIGKILL);
  setvbuf(stdout, NULL, _IOLBF, 0);
  // The main thread blocks both signals: only the worker each is sent to can take it.
  mask(SIG_BLOCK, SIGUSR1);
  mask(SIG_BLOCK, SIGUSR2);
  siginfo_case();
  main_siginfo_case();
  // SA_RESTART resumes read, accept, recvmsg, a terminal read, flock and waitpid; poll, sleeps,
  // epoll, pause and sigsuspend never resume.
  interrupted("read", wait_read, SA_RESTART, 1);
  interrupted("read", wait_read, 0, 0);
  interrupted("accept", wait_accept, SA_RESTART, 1);
  interrupted("accept", wait_accept, 0, 0);
  interrupted("recvmsg", wait_recvmsg, SA_RESTART, 1);
  interrupted("recvmsg", wait_recvmsg, 0, 0);
  interrupted("terminal read", wait_terminal, SA_RESTART, 1);
  interrupted("terminal read", wait_terminal, 0, 0);
  interrupted("flock", wait_flock, SA_RESTART, 1);
  interrupted("flock", wait_flock, 0, 0);
  interrupted("poll", wait_poll, SA_RESTART, 0);
  interrupted("nanosleep", wait_nanosleep, SA_RESTART, 0);
  interrupted("clock_nanosleep", wait_clock_nanosleep, SA_RESTART, 0);
  interrupted("epoll_wait", wait_epoll, SA_RESTART, 0);
  interrupted("cond_wait", wait_condition, 0, 1);
  interrupted("waitpid", wait_child, SA_RESTART, 1);
  interrupted("waitpid", wait_child, 0, 0);
  interrupted("sigsuspend", wait_sigsuspend, 0, 0);
  interrupted("pause", wait_pause, SA_RESTART, 0);
  masked_case();
  ignored_case();
  pending_case();
  results_case();
  fatal_case("term", "default TERM");
  fatal_case("kill", "SIGKILL");
  printf("done\n");
  return 0;
}
