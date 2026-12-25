// What POSIX says about threads, one rule per argument. Each prints what a correct system prints.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <pty.h>
#include <sched.h>
#include <signal.h>
#include <spawn.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/timerfd.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>
#include <wasi/api.h>

#define COUNT 8
#define SPIN_MS 60

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static atomic_int ready, stop, handled;
static int turn, counter, never[2];
static _Thread_local int mine;
static pthread_t handler_thread;

static double now(clockid_t clock) {
  struct timespec time;
  clock_gettime(clock, &time);
  return time.tv_sec * 1e3 + time.tv_nsec / 1e6;
}
// libc has no names for the CPU clocks, but the kernel has the clocks.
static double cpu_time(__wasi_clockid_t clock) {
  __wasi_timestamp_t time = 0;
  if (__wasi_clock_time_get(clock, 0, &time)) return -1;
  return time / 1e6;
}
static void rest(int ms) {
  struct timespec time = {ms / 1000, (ms % 1000) * 1000000L};
  while (nanosleep(&time, &time) < 0 && errno == EINTR) {}
}
static pthread_t begin(void *(*run)(void *), void *argument) {
  pthread_t thread;
  int error = pthread_create(&thread, NULL, run, argument);
  if (error) {
    printf("pthread_create: %s\n", strerror(error));
    exit(99);
  }
  return thread;
}
static void await(int count) {
  while (atomic_load(&ready) < count) rest(1);
}

static void *square(void *argument) {
  long n = (long)argument;
  mine = (int)n;
  rest(n % 3);
  return (void *)(long)(mine * mine);
}
static int join(void) {
  pthread_t threads[COUNT];
  long sum = 0;
  for (long i = 0; i < COUNT; i++) threads[i] = begin(square, (void *)i);
  for (int i = 0; i < COUNT; i++) {
    void *result;
    pthread_join(threads[i], &result);
    sum += (long)result;
  }
  printf("sum %ld, own variable of the first thread %d\n", sum, mine);
  return 0;
}

static void *count(void *argument) {
  for (int i = 0; i < 20000; i++) {
    pthread_mutex_lock(&lock);
    counter++;
    pthread_mutex_unlock(&lock);
  }
  return argument;
}
static int mutex(void) {
  pthread_t threads[4];
  for (int i = 0; i < 4; i++) threads[i] = begin(count, NULL);
  for (int i = 0; i < 4; i++) pthread_join(threads[i], NULL);
  printf("counted %d\n", counter);
  return 0;
}

// Two threads take turns, so each wait needs the other thread's wake.
static void *pong(void *argument) {
  int rounds = (int)(long)argument;
  pthread_mutex_lock(&lock);
  for (int i = 0; i < rounds; i++) {
    while (turn != 1) pthread_cond_wait(&changed, &lock);
    turn = 0;
    pthread_cond_signal(&changed);
  }
  pthread_mutex_unlock(&lock);
  return NULL;
}
static int turns(int rounds, int timed) {
  pthread_t thread = begin(pong, (void *)(long)rounds);
  double from = now(CLOCK_MONOTONIC);
  pthread_mutex_lock(&lock);
  for (int i = 0; i < rounds; i++) {
    turn = 1;
    pthread_cond_signal(&changed);
    while (turn != 0) pthread_cond_wait(&changed, &lock);
  }
  pthread_mutex_unlock(&lock);
  double ms = now(CLOCK_MONOTONIC) - from;
  pthread_join(thread, NULL);
  if (timed) printf("%.4f\n", ms / rounds);
  else printf("%d rounds\n", rounds);
  return 0;
}
static void *nothing(void *argument) { return argument; }
static int starts(int rounds) {
  double from = now(CLOCK_MONOTONIC);
  for (int i = 0; i < rounds; i++) pthread_join(begin(nothing, NULL), NULL);
  printf("%.4f\n", (now(CLOCK_MONOTONIC) - from) / rounds);
  return 0;
}
static int late(void) {
  struct timespec until;
  double from = now(CLOCK_MONOTONIC);
  clock_gettime(CLOCK_REALTIME, &until);
  until.tv_nsec += 30 * 1000000L;
  until.tv_sec += until.tv_nsec / 1000000000L;
  until.tv_nsec %= 1000000000L;
  begin(nothing, NULL);
  pthread_mutex_lock(&lock);
  int error = 0;
  while (error == 0) error = pthread_cond_timedwait(&changed, &lock, &until);
  printf("%s, %s\n", strerror(error), now(CLOCK_MONOTONIC) - from > 20 ? "after a while" : "too early");
  return 0;
}

// Threads that wait in a read, for a wake, in a sleep, and one that computes.
static void *reads(void *argument) {
  char byte;
  atomic_fetch_add(&ready, 1);
  ssize_t n = read(never[0], &byte, 1);
  if (argument) printf("read: %s\n", n < 0 ? strerror(errno) : "something");
  return NULL;
}
static void *waits(void *argument) {
  pthread_mutex_lock(&lock);
  atomic_fetch_add(&ready, 1);
  for (;;) pthread_cond_wait(&changed, &lock);
}
static void *sleeps(void *argument) {
  atomic_fetch_add(&ready, 1);
  for (;;) rest(1000);
}
static void *computes(void *argument) {
  atomic_fetch_add(&ready, 1);
  for (volatile unsigned i = 0;; i++) {}
}
static void busy(void) {
  pipe(never);
  begin(reads, NULL);
  begin(waits, NULL);
  begin(sleeps, NULL);
  begin(computes, NULL);
  await(4);
}
static void *exits(void *argument) { exit((int)(long)argument); }
static int leave(void) {
  busy();
  begin(exits, (void *)7);
  for (;;) rest(1000);
}
static int leave_first(void) {
  busy();
  return 5;
}
static void *replaces(void *argument) {
  execlp("sh", "sh", "-c", "echo replaced $$", NULL);
  printf("exec: %s\n", strerror(errno));
  exit(1);
}
static int replace(void) {
  busy();
  printf("process %d\n", getpid());
  fflush(stdout);
  begin(replaces, NULL);
  for (;;) rest(1000);
}
static void *last(void *argument) {
  rest(20);
  printf("the last thread, joined with %d\n", pthread_join((pthread_t)argument, NULL));
  return NULL;
}
static int first_leaves(void) {
  begin(last, (void *)pthread_self());
  pthread_exit(NULL);
}
// It ends with the shell that started it. When only the shell is killed, nobody else would end it.
static int wait_for_kill(void) {
  pid_t shell = getppid();
  busy();
  puts("ready");
  fflush(stdout);
  while (getppid() == shell) rest(100);
  return 0;
}

static void on_signal(int signal) {
  handler_thread = pthread_self();
  atomic_fetch_add(&handled, 1);
}
static void handle(int signal, int flags) {
  struct sigaction action = {0};
  action.sa_handler = on_signal;
  action.sa_flags = flags;
  sigaction(signal, &action, NULL);
}
static void block(int signal, int how) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, signal);
  pthread_sigmask(how, &set, NULL);
}
static void await_handler(int count) {
  for (int i = 0; i < 2000 && atomic_load(&handled) < count; i++) rest(1);
}
// A signal for the process goes to a thread that lets it through.
static int process_signal(void) {
  pipe(never);
  handle(SIGUSR1, SA_RESTART);
  pthread_t open = begin(reads, NULL);
  await(1);
  block(SIGUSR1, SIG_BLOCK);
  kill(getpid(), SIGUSR1);
  await_handler(1);
  printf("handled %d time, in the %s thread\n", atomic_load(&handled), pthread_equal(handler_thread, open) ? "second" : "first");
  return 0;
}
static void *blocked_waits(void *argument) {
  block(SIGUSR1, SIG_BLOCK);
  return waits(argument);
}
// When all threads block it, it waits until one of them does not.
static int pending_signal(void) {
  handle(SIGUSR1, SA_RESTART);
  block(SIGUSR1, SIG_BLOCK);
  begin(blocked_waits, NULL);
  await(1);
  kill(getpid(), SIGUSR1);
  rest(20);
  int before = atomic_load(&handled);
  block(SIGUSR1, SIG_UNBLOCK);
  printf("handled %d, then %d\n", before, atomic_load(&handled));
  return 0;
}
// The usual way to take signals: all threads hold them back, and one of them waits for them.
static void *takes_signals(void *argument) {
  (void)argument;
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGUSR1);
  sigaddset(&set, SIGTERM);
  printf("%d\n", getpid());
  for (int signal = 0; signal != SIGTERM;) {
    fflush(stdout);
    sigwait(&set, &signal);
    printf("took %d\n", signal);
  }
  return NULL;
}
static int signal_thread(void) {
  block(SIGUSR1, SIG_BLOCK);
  block(SIGTERM, SIG_BLOCK);
  pthread_join(begin(takes_signals, NULL), NULL);
  puts("both threads are done");
  return 0;
}
static int thread_signal(void) {
  pipe(never);
  handle(SIGUSR1, 0);
  pthread_t thread = begin(reads, "tell");
  await(1);
  rest(5);
  printf("sent: %d\n", pthread_kill(thread, SIGUSR1));
  pthread_join(thread, NULL);
  printf("in the %s thread\n", pthread_equal(handler_thread, thread) ? "second" : "first");
  return 0;
}
// A handler that runs while its thread waits for a mutex leaves the wait as it was.
static void *takes(void *argument) {
  atomic_fetch_add(&ready, 1);
  pthread_mutex_lock(&lock);
  puts("got the lock");
  pthread_mutex_unlock(&lock);
  return NULL;
}
static int signal_in_wait(void) {
  handle(SIGUSR1, 0);
  pthread_mutex_lock(&lock);
  pthread_t thread = begin(takes, NULL);
  await(1);
  rest(5);
  for (int i = 1; i <= 3; i++) {
    pthread_kill(thread, SIGUSR1);
    await_handler(i);
  }
  printf("handled %d\n", atomic_load(&handled));
  pthread_mutex_unlock(&lock);
  pthread_join(thread, NULL);
  return 0;
}

// The mask of `ppoll` holds only while it runs. A ready descriptor goes before a signal, and a signal before the clock.
static const char *poll_under(int fd, const sigset_t *mask) {
  struct pollfd entry = {.fd = fd, .events = POLLIN};
  int found = ppoll(&entry, 1, &(struct timespec){.tv_nsec = 5000000}, mask);
  return found < 0 ? strerror(errno) : found ? "ready" : "late";
}
static int masked_poll(void) {
  sigset_t none, before;
  sigemptyset(&none);
  int ends[2];
  pipe(ends);
  handle(SIGUSR1, SA_RESTART);
  block(SIGUSR1, SIG_BLOCK);
  kill(getpid(), SIGUSR1);
  write(ends[1], "x", 1);
  printf("%s, ", poll_under(ends[0], &none));
  printf("handled %d\n", atomic_load(&handled));
  read(ends[0], &(char){0}, 1);
  printf("%s, ", poll_under(ends[0], &none));
  printf("handled %d\n", atomic_load(&handled));
  kill(getpid(), SIGUSR1);
  printf("%s, ", poll_under(ends[0], NULL));
  sigprocmask(SIG_SETMASK, NULL, &before);
  printf("handled %d, %s\n", atomic_load(&handled), sigismember(&before, SIGUSR1) ? "still blocked" : "open");
  return 0;
}

// Whoever wants the lock may never get it from threads that take it again at once.
static atomic_int wanted;
static unsigned long table[1 << 14];
static void *changes(void *argument) {
  atomic_fetch_add(&ready, 1);
  for (unsigned long n = 1; !atomic_load(&stop); n++) {
    while (atomic_load(&wanted)) rest(1);
    pthread_mutex_lock(&lock);
    for (int i = 0; i < 1 << 14; i++) table[i] = n;
    pthread_mutex_unlock(&lock);
  }
  return NULL;
}
// The thread that forks holds the lock, so the child must find a table that is all of one kind.
static void *forks(void *argument) {
  int errors = 0;
  for (int round = 0; round < 5; round++) {
    atomic_store(&wanted, 1);
    pthread_mutex_lock(&lock);
    atomic_store(&wanted, 0);
    pid_t child = fork();
    if (child == 0) {
      for (int i = 1; i < 1 << 14; i++) if (table[i] != table[0]) _exit(1);
      _exit(42);
    }
    pthread_mutex_unlock(&lock);
    int status = 0;
    if (child < 0 || waitpid(child, &status, 0) != child || WEXITSTATUS(status) != 42) errors++;
  }
  printf("%d wrong children\n", errors);
  return NULL;
}
static int fork_from(int first) {
  pthread_t threads[2] = {begin(changes, NULL), begin(changes, NULL)};
  await(2);
  if (first) forks(NULL);
  else pthread_join(begin(forks, NULL), NULL);
  atomic_store(&stop, 1);
  for (int i = 0; i < 2; i++) pthread_join(threads[i], NULL);
  puts("the others went on");
  return 0;
}
// The child of a second thread forks as well, and must not see what its own child changes.
static int value;
static void *forks_twice(void *argument) {
  pid_t child = fork();
  int status = 0;
  if (child == 0) {
    value = 41;
    pid_t second = fork();
    if (second == 0) {
      value = 7;
      _exit(0);
    }
    if (second < 0 || waitpid(second, &status, 0) != second || status != 0) _exit(1);
    _exit(value + 1);
  }
  waitpid(child, &status, 0);
  printf("status %d, value %d\n", WEXITSTATUS(status), value);
  return NULL;
}
static int fork_twice(void) {
  pthread_join(begin(forks_twice, NULL), NULL);
  return 0;
}
static void *forks_often(void *argument) {
  long errors = 0;
  for (int round = 0; round < 10; round++) {
    pid_t child = fork();
    if (child == 0) _exit(42);
    int status = 0;
    if (child < 0 || waitpid(child, &status, 0) != child || WEXITSTATUS(status) != 42) errors++;
  }
  return (void *)errors;
}
static int fork_together(void) {
  pthread_t threads[3];
  long errors = 0;
  for (int i = 0; i < 3; i++) threads[i] = begin(forks_often, NULL);
  for (int i = 0; i < 3; i++) {
    void *result;
    pthread_join(threads[i], &result);
    errors += (long)result;
  }
  printf("%ld wrong children\n", errors);
  return 0;
}
static void *starts_program(void *argument) {
  pid_t child = fork();
  if (child == 0) {
    execlp("echo", "echo", "from a child", NULL);
    _exit(1);
  }
  int status = 0;
  waitpid(child, &status, 0);
  printf("status %d\n", status);
  return NULL;
}
static int fork_exec(void) {
  busy();
  pthread_join(begin(starts_program, NULL), NULL);
  return 0;
}

// Signals find the threads of a program, also of one that another program's second thread has started.
static atomic_int in_first, in_second;
static pthread_t first_thread;
static void notes_thread(int signal) { atomic_fetch_add(pthread_equal(pthread_self(), first_thread) ? &in_first : &in_second, 1); }
static void *rests(void *argument) {
  atomic_fetch_add(&ready, 1);
  while (!atomic_load(&stop)) rest(1);
  for (;;) pause();
}
static int numbers(void) {
  void *result;
  first_thread = pthread_self();
  atomic_store(&ready, 0);
  sigaction(SIGUSR1, &(struct sigaction){.sa_handler = notes_thread}, NULL);
  pthread_t second = begin(rests, NULL);
  await(1);
  int errors = pthread_kill(first_thread, SIGUSR1) + pthread_kill(second, SIGUSR1);
  while (atomic_load(&in_first) + atomic_load(&in_second) < 2 && !errors) rest(1);
  printf("errors %d, first %d, second %d, ", errors, atomic_load(&in_first), atomic_load(&in_second));
  atomic_store(&stop, 1);
  pthread_cancel(second);
  pthread_join(second, &result);
  puts(result == PTHREAD_CANCELED ? "cancelled" : "not cancelled");
  fflush(stdout);
  return 0;
}
static void *starts_numbers(void *argument) {
  for (int is_other = 0; is_other < 2; is_other++) {
    pid_t child = fork();
    if (child == 0) {
      if (is_other) execlp("threads", "threads", "numbers", NULL);
      _exit(numbers());
    }
    waitpid(child, NULL, 0);
  }
  return NULL;
}
static int numbers_of_child(void) {
  pthread_join(begin(starts_numbers, NULL), NULL);
  return 0;
}

static void *spins(void *argument) {
  double from = cpu_time(__WASI_CLOCKID_THREAD_CPUTIME_ID);
  while (cpu_time(__WASI_CLOCKID_THREAD_CPUTIME_ID) - from < SPIN_MS) {}
  return NULL;
}
static int cpu(void) {
  pthread_join(begin(spins, NULL), NULL);
  double own = cpu_time(__WASI_CLOCKID_THREAD_CPUTIME_ID), all = cpu_time(__WASI_CLOCKID_PROCESS_CPUTIME_ID);
  printf("own %s, process %s\n", own < SPIN_MS / 2 ? "small" : "large", all >= SPIN_MS ? "large" : "small");
  return 0;
}
static int limit(void) {
  pthread_t thread;
  int made = 0, error = 0;
  while (made < 1000 && (error = pthread_create(&thread, NULL, waits, NULL)) == 0) made++;
  printf("%d threads, then %s\n", made, strerror(error));
  return 0;
}
static void *grows(void *argument) {
  char *bytes = malloc(12 << 20);
  memset(bytes, 'x', 12 << 20);
  return bytes;
}
static int grow(void) {
  void *bytes;
  pthread_join(begin(grows, NULL), &bytes);
  long sum = 0;
  for (int i = 0; i < 12 << 20; i++) sum += ((char *)bytes)[i] == 'x';
  int fd = open("/tmp/grown", O_CREAT | O_TRUNC | O_RDWR, 0600);
  ssize_t written = write(fd, bytes, 1 << 20);
  printf("%ld bytes, wrote %zd\n", sum, written);
  return 0;
}

static int news;
static void *tells(void *computes) {
  for (;;) {
    if (computes) for (double end = now(CLOCK_MONOTONIC) + 1; now(CLOCK_MONOTONIC) < end;) {}
    else rest(1);
    write(news, "x", 1);
  }
}
static pid_t begin_three(int *from) {
  int ends[2];
  pipe(ends);
  *from = ends[0];
  pid_t child = fork();
  if (child) return close(ends[1]), child;
  news = ends[1];
  begin(tells, NULL);
  begin(tells, &news);
  pthread_mutex_lock(&lock);
  for (;;) pthread_cond_wait(&changed, &lock);
}
// Whether anything new comes within so many milliseconds.
static int speaks(int fd, int ms) {
  char bytes[4096];
  struct pollfd one = {.fd = fd, .events = POLLIN};
  while (poll(&one, 1, 0) > 0 && read(fd, bytes, sizeof bytes) > 0) {}
  return poll(&one, 1, ms) > 0;
}
static int is_silent(int fd) {
  rest(20);
  return !speaks(fd, 50);
}
// A stop holds all threads, whether they compute, sleep or wait. Then only SIGKILL ends the process at once.
static int stopped(void) {
  int from, status;
  pid_t child = begin_three(&from);
  printf("speaks %d\n", speaks(from, 5000));
  kill(child, SIGSTOP);
  waitpid(child, &status, WUNTRACED);
  printf("stopped %d by %d, silent %d\n", WIFSTOPPED(status), WSTOPSIG(status), is_silent(from));
  kill(child, SIGCONT);
  waitpid(child, &status, WCONTINUED);
  printf("continued %d, speaks %d\n", WIFCONTINUED(status), speaks(from, 5000));
  kill(child, SIGSTOP);
  waitpid(child, &status, WUNTRACED);
  kill(child, SIGTERM);
  printf("silent %d, ended %d\n", is_silent(from), waitpid(child, &status, WNOHANG) != 0);
  kill(child, SIGCONT);
  waitpid(child, &status, 0);
  printf("ended by %d\n", WTERMSIG(status));
  child = begin_three(&from);
  speaks(from, 5000);
  kill(child, SIGSTOP);
  waitpid(child, &status, WUNTRACED);
  kill(child, SIGTERM);
  kill(child, SIGKILL);
  waitpid(child, &status, 0);
  printf("ended by %d\n", WTERMSIG(status));
  return 0;
}

#define PLACES 8
#define FAR (1 << 26)
static void *reads_on(void *fd) {
  char byte;
  atomic_fetch_add(&ready, 1);
  while (!atomic_load(&stop)) read(*(int *)fd, &byte, 1);
  return NULL;
}
// A seek that has answered is not undone by a thread that was reading at the same position.
static int seeks(void) {
  int lost = 0, fd = open("/tmp/seeks", O_CREAT | O_TRUNC | O_RDWR, 0600);
  if (ftruncate(fd, (off_t)PLACES * FAR)) return perror("ftruncate"), 1;
  pthread_t reader = begin(reads_on, &fd);
  await(1);
  double end = now(CLOCK_MONOTONIC) + 200;
  for (int i = 0; now(CLOCK_MONOTONIC) < end; i = (i + 1) % PLACES) {
    lseek(fd, (off_t)i * FAR, SEEK_SET);
    for (int look = 0; look < 4; look++) lost += lseek(fd, 0, SEEK_CUR) / FAR != i;
  }
  atomic_store(&stop, 1);
  pthread_join(reader, NULL);
  unlink("/tmp/seeks");
  printf("%d lost\n", lost);
  return 0;
}

#define BLOCK 64
#define AT_WORK_MS 500
static atomic_int open_now;
static void *writes_on(void *argument) {
  atomic_fetch_add(&ready, 1);
  while (!atomic_load(&stop)) write(atomic_load(&open_now), "X", 1);
  return NULL;
}
// Writes files, and counts those with a byte in them that it did not write.
static int counts_foreign(void) {
  int foreign = 0;
  double end = now(CLOCK_MONOTONIC) + AT_WORK_MS;
  while (now(CLOCK_MONOTONIC) < end) {
    char bytes[BLOCK], back[BLOCK + 1];
    int fd = open("/tmp/closes-other", O_CREAT | O_TRUNC | O_RDWR, 0600);
    memset(bytes, 'v', BLOCK);
    write(fd, bytes, BLOCK);
    foreign += pread(fd, back, sizeof back, 0) != BLOCK || memcmp(bytes, back, BLOCK);
    close(fd);
  }
  return foreign > 255 ? 255 : foreign;
}
// A thread closes a file while another one writes to it. Nothing of that may reach a file of another process.
static int closes(void) {
  int status;
  pid_t child = fork();
  if (child == 0) _exit(counts_foreign());
  atomic_store(&open_now, -1);
  pthread_t writer = begin(writes_on, NULL);
  await(1);
  while (waitpid(child, &status, WNOHANG) == 0) {
    int fd = open("/tmp/closes-own", O_CREAT | O_RDWR, 0600);
    atomic_store(&open_now, fd);
    for (volatile int i = 0; i < 200; i++) {}
    close(fd);
  }
  atomic_store(&stop, 1);
  pthread_join(writer, NULL);
  printf("%d files with foreign bytes\n", WEXITSTATUS(status));
  return 0;
}
// The same for sockets, whose calls have a way of their own to the open file.
static void *sends_on(void *argument) {
  atomic_fetch_add(&ready, 1);
  while (!atomic_load(&stop)) send(atomic_load(&open_now), "X", 1, MSG_DONTWAIT | MSG_NOSIGNAL);
  return NULL;
}
static int counts_foreign_messages(void) {
  int foreign = 0;
  double end = now(CLOCK_MONOTONIC) + AT_WORK_MS;
  while (now(CLOCK_MONOTONIC) < end) {
    char bytes[BLOCK];
    int ends[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, ends)) continue;
    send(ends[0], "v", 1, 0);
    foreign += recv(ends[1], bytes, sizeof bytes, MSG_DONTWAIT) != 1 || bytes[0] != 'v';
    foreign += recv(ends[1], bytes, sizeof bytes, MSG_DONTWAIT) > 0;
    foreign += recv(ends[0], bytes, sizeof bytes, MSG_DONTWAIT) > 0;
    close(ends[0]);
    close(ends[1]);
  }
  return foreign > 255 ? 255 : foreign;
}
static int closes_socket(void) {
  int status;
  pid_t child = fork();
  if (child == 0) _exit(counts_foreign_messages());
  atomic_store(&open_now, -1);
  pthread_t sender = begin(sends_on, NULL);
  await(1);
  while (waitpid(child, &status, WNOHANG) == 0) {
    int ends[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, ends)) continue;
    atomic_store(&open_now, ends[0]);
    for (volatile int i = 0; i < 200; i++) {}
    close(ends[0]);
    close(ends[1]);
  }
  atomic_store(&stop, 1);
  pthread_join(sender, NULL);
  printf("%d sockets with foreign bytes\n", WEXITSTATUS(status));
  return 0;
}
// Every call that looks a descriptor up, from a thread that is not the first. The descriptors are the process's.
static void *uses_all(void *argument) {
  int fd = open("/tmp/uses-all", O_CREAT | O_RDWR, 0600), master, slave, ends[2], timer, event, group;
  struct flock whole = {.l_type = F_WRLCK, .l_whence = SEEK_SET};
  struct itimerspec soon = {.it_value = {0, 1000000}};
  struct epoll_event news = {.events = EPOLLIN};
  uint64_t times = 0, sum = 5;
  char byte = 0;
  printf("flock %d, ", flock(fd, LOCK_EX));
  printf("record %d, ", fcntl(fd, F_SETLK, &whole));
  printf("once more %d, ", fcntl(fd, F_SETLKW, &whole));
  printf("terminal %d, ", openpty(&master, &slave, NULL, NULL, NULL));
  printf("rows %d, ", ioctl(slave, TIOCSWINSZ, &(struct winsize){.ws_row = 24}));
  timer = timerfd_create(CLOCK_MONOTONIC, 0);
  timerfd_settime(timer, 0, &soon, NULL);
  read(timer, &times, sizeof times);
  printf("timer %d, ", (int)times);
  event = eventfd(0, 0);
  write(event, &sum, sizeof sum);
  sum = 0;
  read(event, &sum, sizeof sum);
  printf("event %d, ", (int)sum);
  group = epoll_create1(0);
  epoll_ctl(group, EPOLL_CTL_ADD, event, &news);
  sum = 1;
  write(event, &sum, sizeof sum);
  printf("epoll %d, ", epoll_wait(group, &news, 1, 1000));
  socketpair(AF_UNIX, SOCK_STREAM, 0, ends);
  send(ends[0], "s", 1, 0);
  recv(ends[1], &byte, 1, 0);
  printf("socket %c, ", byte);
  // Nothing is still in use by a call that is over, so the reader sees the end.
  shutdown(ends[0], SHUT_WR);
  int pair[2];
  pipe(pair);
  fsync(pair[1]);
  ioctl(pair[1], FIONREAD, &group);
  isatty(pair[1]);
  close(pair[1]);
  printf("end of the pipe %zd\n", read(pair[0], &byte, 1));
  return NULL;
}
static int others(void) {
  pthread_join(begin(uses_all, NULL), NULL);
  return 0;
}

// Calls that wait, while another thread closes their descriptor. As on Linux they go on with what they began with.
#define LONG_WRITE 200001
#define OTHERS_BYTES "of another file\n"
struct way {
  const char *name;
  // Answers the descriptor that is used, and in `other` the one that ends the wait.
  int (*make)(int *other);
  long (*call)(int fd);
  void (*end)(int other);
};
static int make_pipe(int *other) {
  int ends[2];
  pipe(ends);
  *other = ends[1];
  return ends[0];
}
static int make_event(int *other) {
  int fd = eventfd(0, 0);
  *other = dup(fd);
  return fd;
}
static int make_timer(int *other) {
  int fd = timerfd_create(CLOCK_MONOTONIC, 0);
  *other = dup(fd);
  return fd;
}
static int make_sockets(int *other) {
  int ends[2];
  socketpair(AF_UNIX, SOCK_STREAM, 0, ends);
  *other = ends[1];
  return ends[0];
}
static struct sockaddr_un server = {.sun_family = AF_UNIX, .sun_path = "/tmp/waits-server"};
static int make_server(int *other) {
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  unlink(server.sun_path);
  bind(fd, (struct sockaddr *)&server, sizeof server);
  listen(fd, 1);
  *other = socket(AF_UNIX, SOCK_STREAM, 0);
  return fd;
}
static int make_lock(int *other) {
  *other = open("/tmp/waits-lock", O_CREAT | O_RDWR, 0600);
  flock(*other, LOCK_EX);
  return open("/tmp/waits-lock", O_RDWR);
}
static int make_group(int *other) {
  int fd = epoll_create1(0);
  *other = eventfd(0, 0);
  epoll_ctl(fd, EPOLL_CTL_ADD, *other, &(struct epoll_event){.events = EPOLLIN});
  return fd;
}
static int make_terminal(int *other) {
  int slave;
  openpty(other, &slave, NULL, NULL, NULL);
  return slave;
}
static long call_read(int fd) {
  char bytes[64];
  return read(fd, bytes, sizeof bytes);
}
static long call_receive(int fd) {
  char byte;
  return recv(fd, &byte, 1, 0);
}
static long call_accept(int fd) {
  int accepted = accept(fd, NULL, NULL);
  if (accepted >= 0) close(accepted);
  return accepted < 0 ? -1 : 0;
}
static long call_lock(int fd) { return flock(fd, LOCK_EX); }
static long call_wait(int fd) {
  struct epoll_event news;
  return epoll_wait(fd, &news, 1, -1);
}
static void end_byte(int other) { write(other, "b", 1); }
static void end_close(int other) { close(other); }
static void end_count(int other) { write(other, &(uint64_t){1}, sizeof(uint64_t)); }
static void end_timer(int other) { timerfd_settime(other, 0, &(struct itimerspec){.it_value = {0, 1000000}}, NULL); }
static void end_connect(int other) { connect(other, (struct sockaddr *)&server, sizeof server); }
static void end_unlock(int other) { flock(other, LOCK_UN); }
static void end_line(int other) { write(other, "ab\n", 3); }
static const struct way ways[] = {
  {"pipe", make_pipe, call_read, end_byte}, {"end of a pipe", make_pipe, call_read, end_close}, {"event", make_event, call_read, end_count},
  {"timer", make_timer, call_read, end_timer}, {"socket", make_sockets, call_receive, end_byte}, {"server", make_server, call_accept, end_connect},
  {"lock", make_lock, call_lock, end_unlock}, {"epoll", make_group, call_wait, end_count}, {"terminal", make_terminal, call_read, end_line},
};
struct waiter {
  const struct way *way;
  int fd, error;
  long result;
};
static void *waits_on(void *argument) {
  struct waiter *waiter = argument;
  atomic_fetch_add(&ready, 1);
  waiter->result = waiter->way->call(waiter->fd);
  waiter->error = errno;
  return NULL;
}
static int another_file(void) {
  int fd = open("/tmp/waits-other", O_CREAT | O_TRUNC | O_RDWR, 0600);
  write(fd, OTHERS_BYTES, sizeof OTHERS_BYTES - 1);
  lseek(fd, 0, SEEK_SET);
  return fd;
}
// `rest_ms` is for the thread to begin its wait. If that was too short, the next try takes longer.
static struct waiter wait_once(const struct way *way, int is_reused, int rest_ms) {
  int other, file = another_file();
  struct waiter waiter = {way, way->make(&other)};
  atomic_store(&ready, 0);
  pthread_t thread = begin(waits_on, &waiter);
  await(1);
  rest(rest_ms);
  if (is_reused) dup2(file, waiter.fd);
  else close(waiter.fd);
  way->end(other);
  pthread_join(thread, NULL);
  close(file);
  if (is_reused) close(waiter.fd);
  if (way->end != end_close) close(other);
  return waiter;
}
static int waits_closed(void) {
  for (int is_reused = 0; is_reused < 2; is_reused++) {
    for (size_t i = 0; i < sizeof ways / sizeof *ways; i++) {
      struct waiter as_it_should = {&ways[i]}, waiter = {&ways[i]};
      int other, fd = ways[i].make(&other);
      ways[i].end(other);
      as_it_should.result = ways[i].call(fd);
      close(fd);
      if (ways[i].end != end_close) close(other);
      for (int ms = 20; ms <= 2000; ms *= 10) {
        waiter = wait_once(&ways[i], is_reused, ms);
        if (waiter.result == as_it_should.result) break;
      }
      if (waiter.result == as_it_should.result) printf("%s %ld, ", ways[i].name, waiter.result);
      else printf("%s %ld instead of %ld (%s), ", ways[i].name, waiter.result, as_it_should.result, waiter.result < 0 ? strerror(waiter.error) : "of another file");
    }
    puts(is_reused ? "number given out again" : "closed");
  }
  return 0;
}
static char long_text[LONG_WRITE];
static void *writes_long(void *argument) {
  atomic_fetch_add(&ready, 1);
  return (void *)write((int)(long)argument, long_text, sizeof long_text);
}
// The first part of a long write is in the pipe when its descriptor comes to mean a file.
static int writes_closed(void) {
  long written = 0, got = 0, in_file = 0;
  for (int ms = 20; ms <= 2000 && got != LONG_WRITE; ms *= 10) {
    int ends[2], file = open("/tmp/waits-other", O_CREAT | O_TRUNC | O_RDWR, 0600);
    static char bytes[4096];
    pipe(ends);
    atomic_store(&ready, 0);
    pthread_t thread = begin(writes_long, (void *)(long)ends[1]);
    await(1);
    rest(ms);
    dup2(file, ends[1]);
    got = 0;
    for (long n; (n = read(ends[0], bytes, sizeof bytes)) > 0;) got += n;
    pthread_join(thread, (void **)&written);
    in_file = lseek(file, 0, SEEK_END);
    close(ends[0]);
    close(ends[1]);
    close(file);
  }
  printf("wrote %ld, %ld came, %ld in the other file\n", written, got, in_file);
  return 0;
}
static void looks(int signal) {
  int fd = open("/tmp/waits-other", O_RDONLY);
  close(fd);
  atomic_fetch_add(&handled, 1);
}
// Once a handler has run, the call is made again, and then the descriptor means what it means by now.
static int waits_handled(void) {
  for (int restarts = 1; restarts >= 0; restarts--) {
    struct waiter waiter = {&ways[0]};
    int other, file = another_file();
    waiter.fd = make_pipe(&other);
    sigaction(SIGUSR1, &(struct sigaction){.sa_handler = looks, .sa_flags = restarts ? SA_RESTART : 0}, NULL);
    atomic_store(&ready, 0);
    pthread_t thread = begin(waits_on, &waiter);
    await(1);
    rest(100);
    dup2(file, waiter.fd);
    pthread_kill(thread, SIGUSR1);
    pthread_join(thread, NULL);
    printf("%s, ", waiter.result < 0 ? strerror(waiter.error) : waiter.result == sizeof OTHERS_BYTES - 1 ? "the other file" : "the first one");
    close(file);
    close(waiter.fd);
    close(other);
  }
  printf("handled %d\n", atomic_load(&handled));
  return 0;
}

// Calls of several megabytes give way in the middle. If the descriptor means another file from then on, the rest still belongs to the first.
#define LEAST_MUCH (2 << 20)
#define MOST_MUCH (8 << 20)
// On a busy computer many calls are over before this thread looks, so it tries again until one was interrupted, for so long at the most.
#define CUT_MS 20000
struct mover {
  const char *name;
  ssize_t (*move)(int fd, size_t size);
  int fd;
  size_t size;
  ssize_t result;
};
static char *much;
static atomic_int is_over;
static ssize_t much_written(int fd, size_t size) { return write(fd, much, size); }
static ssize_t much_placed(int fd, size_t size) { return pwrite(fd, much, size, 0); }
static void *moves_much(void *argument) {
  struct mover *mover = argument;
  mover->result = mover->move(mover->fd, mover->size);
  atomic_store(&is_over, 1);
  return NULL;
}
static size_t size_of(int fd) {
  struct stat about = {0};
  fstat(fd, &about);
  return about.st_size;
}
static int is_all(int fd, size_t size, char byte) {
  static char bytes[4096];
  for (size_t at = 0; at < size; ) {
    ssize_t n = pread(fd, bytes, sizeof bytes, at);
    if (n <= 0) return 0;
    for (ssize_t i = 0; i < n; i++) if (bytes[i] != byte) return 0;
    at += n;
  }
  return 1;
}
// Answers whether the descriptor was given away in the middle of the call. `wrong` counts what the call did to the wrong file.
static int move_once(struct mover *mover, int *wrong) {
  int other = another_file(), own = open("/tmp/moves-much", O_CREAT | O_TRUNC | O_RDWR, 0600);
  char bytes[64];
  memset(much, 'a', mover->size);
  mover->fd = dup(own);
  atomic_store(&is_over, 0);
  pthread_t thread = begin(moves_much, mover);
  while (size_of(own) == 0 && !atomic_load(&is_over)) sched_yield();
  dup2(other, mover->fd);
  int is_cut = size_of(own) < mover->size;
  pthread_join(thread, NULL);
  memset(bytes, 0, sizeof bytes);
  *wrong += mover->result != (ssize_t)mover->size || size_of(own) != mover->size;
  *wrong += pread(other, bytes, sizeof bytes, 0) != sizeof OTHERS_BYTES - 1 || strcmp(bytes, OTHERS_BYTES);
  *wrong += !is_all(own, mover->size, 'a');
  close(mover->fd);
  close(own);
  close(other);
  return is_cut;
}
static int moves_cut(void) {
  struct mover movers[] = {{"write", much_written}, {"pwrite", much_placed}};
  much = malloc(MOST_MUCH);
  for (size_t i = 0; i < sizeof movers / sizeof *movers; i++) {
    int is_cut = 0, wrong = 0;
    movers[i].size = LEAST_MUCH;
    for (double end = now(CLOCK_MONOTONIC) + CUT_MS; !is_cut && now(CLOCK_MONOTONIC) < end; ) {
      is_cut = move_once(&movers[i], &wrong);
      if (movers[i].size < MOST_MUCH) movers[i].size *= 2;
    }
    printf("%s %s, %d wrong\n", movers[i].name, is_cut ? "cut" : "never cut", wrong);
  }
  unlink("/tmp/moves-much");
  return 0;
}

// Whatever a call notes for itself while it waits ends with that call. In these a handler gives the descriptor away, or makes calls
// of the same kind, and what follows must not find the notes of the first call.
static void (*meanwhile)(void);
static int waited_on, given, locked;
static void runs_meanwhile(int signal) {
  if (meanwhile) meanwhile();
  meanwhile = NULL;
}
static void handle_soon(void (*run)(void)) {
  meanwhile = run;
  sigaction(SIGALRM, &(struct sigaction){.sa_handler = runs_meanwhile, .sa_flags = SA_RESTART}, NULL);
  setitimer(ITIMER_REAL, &(struct itimerval){.it_value = {0, 50000}}, NULL);
}
static void gives_away(void) { dup2(given, waited_on); }
// `waited_on` comes to mean the end of a pipe that has a byte.
static void read_while_given_away(void) {
  int ends[2];
  char byte;
  pipe(ends);
  write(ends[1], "x", 1);
  given = ends[0];
  handle_soon(gives_away);
  read(waited_on, &byte, 1);
  while (meanwhile) rest(1);
  close(waited_on);
  close(ends[0]);
  close(ends[1]);
}
static struct flock range_of(int start, int length) { return (struct flock){.l_type = F_WRLCK, .l_whence = SEEK_SET, .l_start = start, .l_len = length}; }
static void locks_elsewhere(void) {
  struct flock range = range_of(100, 1);
  fcntl(locked, F_SETLK, &range);
  write(given, "h", 1);
}
static void note_of_lock(void) {
  int has_it[2], may_go[2];
  char byte;
  pipe(has_it);
  pipe(may_go);
  locked = open("/tmp/notes", O_CREAT | O_RDWR, 0600);
  given = may_go[1];
  struct flock range = range_of(0, 10);
  if (!fork()) {
    fcntl(locked, F_SETLK, &range);
    write(has_it[1], "l", 1);
    read(may_go[0], &byte, 1);
    rest(20);
    _exit(0);
  }
  read(has_it[0], &byte, 1);
  handle_soon(locks_elsewhere);
  fcntl(locked, F_SETLKW, &range);
  wait(NULL);
  fflush(stdout);
  if (!fork()) {
    fcntl(locked, F_GETLK, &range);
    if (range.l_type == F_UNLCK) printf("no lock\n");
    else printf("lock of %d from %d\n", (int)range.l_len, (int)range.l_start);
    exit(0);
  }
  wait(NULL);
  close(locked);
  unlink("/tmp/notes");
}
static int slave_with(int tenths, int *master) {
  int slave;
  struct termios rules;
  openpty(master, &slave, NULL, NULL, NULL);
  tcgetattr(slave, &rules);
  cfmakeraw(&rules);
  rules.c_cc[VMIN] = 0;
  rules.c_cc[VTIME] = tenths;
  tcsetattr(slave, TCSANOW, &rules);
  return slave;
}
static void note_of_terminal(void) {
  int first, second;
  char bytes[8];
  waited_on = slave_with(3, &first);
  read_while_given_away();
  rest(400);
  int slave = slave_with(100, &second);
  if (!fork()) {
    rest(100);
    write(second, "ab", 2);
    _exit(0);
  }
  printf("terminal %zd\n", read(slave, bytes, sizeof bytes));
  wait(NULL);
  close(first);
  close(second);
  close(slave);
}
static void note_of_socket(void) {
  int first[2], second[2];
  char bytes[8];
  struct timeval limit = {10};
  socketpair(AF_UNIX, SOCK_STREAM, 0, first);
  socketpair(AF_UNIX, SOCK_STREAM, 0, second);
  setsockopt(first[0], SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit);
  setsockopt(second[0], SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit);
  waited_on = first[0];
  read_while_given_away();
  write(second[1], "abc", 3);
  printf("socket %zd\n", read(second[0], bytes, sizeof bytes));
  close(first[1]);
  close(second[0]);
  close(second[1]);
}
extern char **environ;
static void note_of_fifo(void) {
  posix_spawn_file_actions_t actions;
  pid_t child;
  int status;
  mkfifo("/tmp/notes", 0600);
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addopen(&actions, 9, "/tmp/notes", O_RDWR, 0);
  int errors = posix_spawnp(&child, "cat", &actions, NULL, (char *[]){"cat", "/dev/null", NULL}, environ);
  int file = open("/dev/null", O_RDONLY);
  printf("spawn %d, open %s\n", errors, file < 0 ? strerror(errno) : "ok");
  if (!errors) waitpid(child, &status, 0);
  close(file);
  unlink("/tmp/notes");
}
static int notes(void) {
  note_of_lock();
  note_of_terminal();
  note_of_socket();
  note_of_fifo();
  return 0;
}

static int calls_each;
// The microseconds of one call that reads 4 KiB, and of one that only asks for the position.
static void *times_reads(void *argument) {
  double *times = argument;
  char bytes[4096];
  int fd = open("/tmp/reads", O_RDONLY);
  double from = now(CLOCK_MONOTONIC);
  for (int i = 0; i < calls_each; i++) pread(fd, bytes, sizeof bytes, 0);
  times[0] = (now(CLOCK_MONOTONIC) - from) * 1e3 / calls_each;
  from = now(CLOCK_MONOTONIC);
  for (int i = 0; i < calls_each; i++) lseek(fd, 0, SEEK_CUR);
  times[1] = (now(CLOCK_MONOTONIC) - from) * 1e3 / calls_each;
  close(fd);
  return NULL;
}
// What a call costs in a process with one thread, beside one that only waits, and in four at once.
static int time_reads(int count) {
  char bytes[4096] = {0};
  int fd = open("/tmp/reads", O_CREAT | O_TRUNC | O_WRONLY, 0600);
  write(fd, bytes, sizeof bytes);
  close(fd);
  calls_each = count;
  double alone[2], beside[2], four[4][2];
  times_reads(alone);
  begin(waits, NULL);
  times_reads(beside);
  pthread_t threads[4];
  for (int i = 0; i < 4; i++) threads[i] = begin(times_reads, four[i]);
  for (int i = 0; i < 4; i++) pthread_join(threads[i], NULL);
  for (int i = 0; i < 2; i++) printf("%.2f %.2f %.2f\n", alone[i], beside[i], (four[0][i] + four[1][i] + four[2][i] + four[3][i]) / 4);
  exit(0);
}

// More than a pipe holds, again and again.
static void *fills_pipe(void *argument) {
  static char bytes[1 << 18];
  memset(bytes, 'x', sizeof bytes);
  ready++;
  for (;;) write(2, bytes, sizeof bytes);
}
static void *makes_calls(void *argument) {
  int fd = open("/tmp/changes", O_CREAT | O_RDWR, 0600);
  ready++;
  for (;;) pwrite(fd, "x", 1, 0);
}
// The test lets this `mkdir` break down in the kernel, while one thread is in the middle of a write and another one makes calls.
static int broken_call(void) {
  begin(fills_pipe, NULL);
  begin(makes_calls, NULL);
  while (ready < 2) rest(1);
  rest(50);
  mkdir("/tmp/broken-call", 0700);
  printf("went on\n");
  return 0;
}

static const struct {
  const char *name;
  int (*run)(void);
} cases[] = {
  {"join", join}, {"mutex", mutex}, {"late", late}, {"leave", leave}, {"leave-first", leave_first}, {"replace", replace},
  {"first-leaves", first_leaves}, {"wait-for-kill", wait_for_kill}, {"process-signal", process_signal}, {"pending-signal", pending_signal},
  {"thread-signal", thread_signal}, {"signal-thread", signal_thread}, {"signal-in-wait", signal_in_wait}, {"fork-exec", fork_exec}, {"fork-twice", fork_twice}, {"fork-together", fork_together}, {"masked-poll", masked_poll}, {"cpu", cpu}, {"limit", limit}, {"grow", grow}, {"stopped", stopped}, {"seeks", seeks}, {"closes", closes}, {"closes-socket", closes_socket}, {"others", others},
  {"waits-closed", waits_closed}, {"writes-closed", writes_closed}, {"waits-handled", waits_handled}, {"moves-cut", moves_cut}, {"notes", notes}, {"numbers", numbers}, {"numbers-of-child", numbers_of_child}, {"broken-call", broken_call},
};
int main(int argc, char **argv) {
  const char *name = argc > 1 ? argv[1] : "";
  int number = argc > 2 ? atoi(argv[2]) : 1000;
  if (!strcmp(name, "turns")) return turns(number, 0);
  if (!strcmp(name, "time-turns")) return turns(number, 1);
  if (!strcmp(name, "time-starts")) return starts(number);
  if (!strcmp(name, "time-reads")) return time_reads(number);
  if (!strcmp(name, "fork")) return fork_from(0);
  if (!strcmp(name, "fork-first")) return fork_from(1);
  for (size_t i = 0; i < sizeof cases / sizeof *cases; i++) if (!strcmp(name, cases[i].name)) return cases[i].run();
  fprintf(stderr, "no case %s\n", name);
  return 2;
}
