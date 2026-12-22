// Named semaphores, compared with Linux: the calls and their errors, signals and
// cancellation in both waits, and one semaphore used by several processes.
#include "fixture.h"
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <semaphore.h>
#include <signal.h>
#include <spawn.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define SETTLE_US 20000
#define POLL_US 1000
#define HANDLERS 5
#define FAR_SECONDS 100
#define LONGEST_NAME 251
#define ROUNDS 200
#define WAITERS 4
#define POSTS 1000
#define NAME_BYTES 64

static char ping[NAME_BYTES], pong[NAME_BYTES];
static sem_t *waited;
static atomic_int handled, returned;

// Several runs share Linux's /dev/shm, so every name carries the process id.
static void name_semaphores(int pid) {
  snprintf(ping, sizeof ping, "/waffle-ping-%d", pid);
  snprintf(pong, sizeof pong, "/waffle-pong-%d", pid);
}

static sem_t *create(const char *name, unsigned value) {
  sem_t *sem = sem_open(name, O_CREAT | O_EXCL, 0600, value);
  REQUIRE(sem != SEM_FAILED);
  return sem;
}

static sem_t *reopen(const char *name) {
  sem_t *sem = sem_open(name, 0);
  REQUIRE(sem != SEM_FAILED);
  return sem;
}

static void discard(sem_t *sem, const char *name) {
  REQUIRE(sem_close(sem) == 0);
  REQUIRE(sem_unlink(name) == 0);
}

static int value_of(sem_t *sem) {
  int value;
  REQUIRE(sem_getvalue(sem, &value) == 0);
  return value;
}

// musl and glibc word their messages differently.
static const char *error_name(int error) {
  static const struct {
    int error;
    const char *name;
  } names[] = {
      {0, "ok"},           {EAGAIN, "EAGAIN"},       {EEXIST, "EEXIST"},
      {EINTR, "EINTR"},    {EINVAL, "EINVAL"},       {ENAMETOOLONG, "ENAMETOOLONG"},
      {ENOENT, "ENOENT"},  {EOVERFLOW, "EOVERFLOW"}, {ETIMEDOUT, "ETIMEDOUT"},
  };
  for (size_t i = 0; i < sizeof names / sizeof *names; i++)
    if (names[i].error == error) return names[i].name;
  return strerror(error);
}

static void report(const char *what, int result) {
  REQUIRE(result == 0 || result == -1);
  say("%s: %s\n", what, error_name(result ? errno : 0));
}

static struct timespec seconds_ahead(time_t seconds) {
  struct timespec at;
  REQUIRE(clock_gettime(CLOCK_REALTIME, &at) == 0);
  at.tv_sec += seconds;
  return at;
}

static void report_open(const char *what, const char *name, int flags, unsigned value) {
  sem_t *sem = sem_open(name, flags, 0600, value);
  say("open %s: %s\n", what, error_name(sem == SEM_FAILED ? errno : 0));
  if (sem != SEM_FAILED) REQUIRE(sem_close(sem) == 0);
}

static void report_unlink(const char *what, const char *name) {
  int result = sem_unlink(name);
  say("unlink %s: %s\n", what, error_name(result ? errno : 0));
}

static void names(void) {
  char name[LONGEST_NAME + 3];
  int used = snprintf(name, sizeof name, "%s", ping);
  memset(name + used, 'n', sizeof name - used);
  name[LONGEST_NAME + 2] = 0;
  report_open("too long", name, O_CREAT, 0);
  // Not compared: glibc 2.42 and older pass this name to the kernel, which answers
  // ENAMETOOLONG. Newer ones refuse it themselves with ENOENT, and so does Waffle.
#ifdef __wasm__
  REQUIRE(sem_unlink(name) == -1 && errno == ENOENT);
#endif
  name[LONGEST_NAME + 1] = 0;
  report_open("longest", name, O_CREAT, 0);
  report_unlink("longest", name);
  report_open("empty", "/", O_CREAT, 0);
  report_unlink("empty", "/");
  report_open("with a slash", "/a/b", O_CREAT, 0);
  report_unlink("with a slash", "/a/b");
  report_open("missing", ping, 0, 0);
  report_unlink("missing", ping);
  report_open("value too large", ping, O_CREAT, (unsigned)SEM_VALUE_MAX + 1);
}

static void check_file(void) {
  char path[NAME_BYTES + 16];
  snprintf(path, sizeof path, "/dev/shm/sem.%s", ping + 1);
  struct stat st;
  REQUIRE(stat(path, &st) == 0);
  say("file regular %d mode %o\n", S_ISREG(st.st_mode), (unsigned)st.st_mode & 07777);
}

static void api(void) {
  names();
  REQUIRE(umask(027) >= 0);
  sem_t *sem = sem_open(ping, O_CREAT, 0666, 2);
  REQUIRE(sem != SEM_FAILED);
  check_file();
  report_open("exclusive again", ping, O_CREAT | O_EXCL, 0);
  report_open("too large a value again", ping, O_CREAT, (unsigned)SEM_VALUE_MAX + 1);
  REQUIRE(reopen(ping) == sem && sem_close(sem) == 0);
  say("value %d\n", value_of(sem));
  REQUIRE(sem_wait(sem) == 0 && sem_trywait(sem) == 0);
  report("try", sem_trywait(sem));
  struct timespec past = seconds_ahead(-1);
  report("past", sem_timedwait(sem, &past));
  REQUIRE(sem_post(sem) == 0 && sem_timedwait(sem, &past) == 0);
  past.tv_nsec = -1;
  report("bad time", sem_timedwait(sem, &past));

  // The value outlives every open, and an unlinked semaphore its name.
  REQUIRE(sem_post(sem) == 0 && sem_close(sem) == 0);
  sem = reopen(ping);
  say("kept %d\n", value_of(sem));
  REQUIRE(sem_unlink(ping) == 0 && sem_post(sem) == 0);
  sem_t *next = create(ping, 7);
  say("unlinked %d, new %d, apart %d\n", value_of(sem), value_of(next), sem != next);
  REQUIRE(sem_close(sem) == 0);
  discard(next, ping);

  sem = create(ping, SEM_VALUE_MAX);
  report("post when full", sem_post(sem));
  discard(sem, ping);

  sem_t unnamed;
  REQUIRE(sem_init(&unnamed, 0, 1) == 0 && sem_wait(&unnamed) == 0);
  report("unnamed try", sem_trywait(&unnamed));
}

static void count_handler(int signal) {
  (void)signal;
  atomic_fetch_add(&handled, 1);
}

static void post_handler(int signal) {
  (void)signal;
  REQUIRE(sem_post(waited) == 0);
}

static void install(int signal, void (*handler)(int), int flags) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_handler = handler;
  action.sa_flags = flags;
  REQUIRE(sigemptyset(&action.sa_mask) == 0);
  REQUIRE(sigaction(signal, &action, NULL) == 0);
}

static void *wait_once(void *timed) {
  struct timespec far = seconds_ahead(FAR_SECONDS);
  int result = timed ? sem_timedwait(waited, &far) : sem_wait(waited);
  intptr_t error = result ? errno : 0;
  atomic_store(&returned, 1);
  return (void *)error;
}

// A handler that runs before the wait begins does not end it, so this sends
// more until one does.
static void send_until_returned(pthread_t thread) {
  while (!atomic_load(&returned)) {
    pthread_kill(thread, SIGUSR1);
    usleep(POLL_US);
  }
}

static void run_handlers(pthread_t thread) {
  usleep(SETTLE_US);
  for (int sent = 0; sent < HANDLERS; sent++) {
    REQUIRE(pthread_kill(thread, SIGUSR1) == 0);
    while (atomic_load(&handled) <= sent) usleep(POLL_US);
  }
  usleep(SETTLE_US);
  REQUIRE(!atomic_load(&returned));
}

static void report_signal(const char *what, int timed, int flags) {
  install(SIGUSR1, count_handler, flags);
  atomic_store(&handled, 0);
  atomic_store(&returned, 0);
  pthread_t thread = start(wait_once, timed ? &handled : NULL);
  // Only sem_wait restarts.
  if (flags == SA_RESTART && !timed) run_handlers(thread);
  else send_until_returned(thread);
  // A restarted wait is still there to take the unit; an ended one leaves it.
  REQUIRE(sem_post(waited) == 0);
  intptr_t error = (intptr_t)join(thread);
  say("%s: %s, left %d\n", what, error ? error_name((int)error) : "took the unit", value_of(waited));
  while (value_of(waited)) REQUIRE(sem_wait(waited) == 0);
}

static void signals(void) {
  waited = create(ping, 0);
  report_signal("wait", 0, 0);
  report_signal("wait restart", 0, SA_RESTART);
  report_signal("timedwait", 1, 0);
  report_signal("timedwait restart", 1, SA_RESTART);
  install(SIGUSR2, post_handler, SA_RESTART);
  pthread_t thread = start(wait_once, NULL);
  usleep(SETTLE_US);
  REQUIRE(pthread_kill(thread, SIGUSR2) == 0);
  // Join first: C may evaluate the arguments of one call in any order.
  int error = (int)(intptr_t)join(thread);
  say("handler posts: %d, left %d\n", error, value_of(waited));
  discard(waited, ping);
}

static void report_cancel(const char *what, int timed) {
  pthread_t thread = start(wait_once, timed ? &handled : NULL);
  usleep(SETTLE_US);
  REQUIRE(pthread_cancel(thread) == 0);
  int canceled = join(thread) == PTHREAD_CANCELED;
  // The canceled wait takes no unit.
  REQUIRE(sem_post(waited) == 0);
  say("%s canceled %d, left %d\n", what, canceled, value_of(waited));
  REQUIRE(sem_wait(waited) == 0);
}

static void cancel(void) {
  waited = create(ping, 0);
  report_cancel("wait", 0);
  report_cancel("timedwait", 1);
  discard(waited, ping);
}

static pid_t spawn_peer(char *self, char *role) {
  char pid[16];
  snprintf(pid, sizeof pid, "%d", (int)getpid());
  char *args[] = {self, role, pid, NULL};
  char *env[] = {NULL};
  pid_t child;
  REQUIRE(posix_spawn(&child, self, NULL, NULL, args, env) == 0);
  return child;
}

static int wait_for(pid_t child) {
  int status;
  REQUIRE(waitpid(child, &status, 0) == child);
  return status;
}

static void expect_exit(pid_t child) {
  int status = wait_for(child);
  REQUIRE(WIFEXITED(status) && WEXITSTATUS(status) == 0);
}

static void answer(void) {
  sem_t *in = reopen(ping), *out = reopen(pong);
  for (int round = 0; round < ROUNDS; round++)
    REQUIRE(sem_wait(in) == 0 && sem_post(out) == 0);
}

// Takes the one unit, says so, and waits to be killed with it.
static void hold(void) {
  sem_t *unit = reopen(ping), *held = reopen(pong);
  REQUIRE(sem_wait(unit) == 0 && sem_post(held) == 0);
  for (;;) pause();
}

static void processes(char *self) {
  sem_t *out = create(ping, 0), *in = create(pong, 0);
  pid_t peer = spawn_peer(self, "answer");
  for (int round = 0; round < ROUNDS; round++)
    REQUIRE(sem_post(out) == 0 && sem_wait(in) == 0);
  expect_exit(peer);
  say("ping-pong left %d %d\n", value_of(out), value_of(in));

  // A killed holder gives nothing back.
  REQUIRE(sem_post(out) == 0);
  peer = spawn_peer(self, "hold");
  REQUIRE(sem_wait(in) == 0 && kill(peer, SIGKILL) == 0);
  int status = wait_for(peer);
  say("killed holder %d left %d\n", WIFSIGNALED(status), value_of(out));
  discard(out, ping);
  discard(in, pong);
}

static void *take_share(void *done) {
  for (int unit = 0; unit < POSTS; unit++)
    REQUIRE(sem_wait(waited) == 0 && sem_post(done) == 0);
  return NULL;
}

static void take(void) {
  waited = reopen(ping);
  take_share(reopen(pong));
}

// Threads of one process and several other processes take exactly the units posted.
static void contend(char *self) {
  waited = create(ping, 0);
  sem_t *done = create(pong, 0);
  pid_t peers[WAITERS];
  pthread_t threads[WAITERS];
  for (int i = 0; i < WAITERS; i++) peers[i] = spawn_peer(self, "take");
  for (int i = 0; i < WAITERS; i++) threads[i] = start(take_share, done);
  for (int unit = 0; unit < 2 * WAITERS * POSTS; unit++) REQUIRE(sem_post(waited) == 0);
  for (int i = 0; i < WAITERS; i++) join(threads[i]);
  for (int i = 0; i < WAITERS; i++) expect_exit(peers[i]);
  say("posted %d, taken %d, left %d\n", 2 * WAITERS * POSTS, value_of(done), value_of(waited));
  discard(waited, ping);
  discard(done, pong);
}

int main(int argc, char **argv) {
  REQUIRE(argc >= 2);
  name_semaphores(argc > 2 ? atoi(argv[2]) : (int)getpid());
  const char *mode = argv[1];
  if (!strcmp(mode, "api")) api();
  else if (!strcmp(mode, "signals")) signals();
  else if (!strcmp(mode, "cancel")) cancel();
  else if (!strcmp(mode, "processes")) processes(argv[0]);
  else if (!strcmp(mode, "contend")) contend(argv[0]);
  else if (!strcmp(mode, "answer")) answer();
  else if (!strcmp(mode, "hold")) hold();
  else if (!strcmp(mode, "take")) take();
  else return 2;
  return 0;
}
