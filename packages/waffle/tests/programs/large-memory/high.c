/* What programs do with addresses above 2 GiB: `high WHAT`. LARGE_THREADS_MEMORY tells the build how much memory it wants. */
#include "large.h"
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <semaphore.h>
#include <spawn.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <time.h>

extern char **environ;
enum { TURNS = 2000, ADDS = 20000, ADDERS = 4, SOON_NS = 20000000, MARK = 0x5a };

struct table {
  pthread_mutex_t lock;
  pthread_cond_t turned;
  pthread_barrier_t met;
  sem_t begun;
  int turn;
  long sum;
  long long wide;
  char *bytes;
  int out;
};
static struct table *table_in(char *room) {
  struct table *table = (struct table *)room;
  memset(table, 0, sizeof *table);
  pthread_mutex_init(&table->lock, NULL);
  pthread_cond_init(&table->turned, NULL);
  pthread_barrier_init(&table->met, NULL, ADDERS);
  sem_init(&table->begun, 0, 0);
  return table;
}
static pthread_t begin(void *(*run)(void *), void *given, const pthread_attr_t *how) {
  pthread_t thread;
  if ((errno = pthread_create(&thread, how, run, given))) give_up("pthread_create");
  return thread;
}
static void *join(pthread_t thread) {
  void *left = NULL;
  if ((errno = pthread_join(thread, &left))) give_up("pthread_join");
  return left;
}
static struct timespec soon(void) {
  struct timespec at;
  clock_gettime(CLOCK_REALTIME, &at);
  at.tv_nsec += SOON_NS;
  at.tv_sec += at.tv_nsec / 1000000000;
  at.tv_nsec %= 1000000000;
  return at;
}

/* `waits` */

static void take_turns(struct table *table, int mine) {
  for (int left = TURNS; left > 0; left--) {
    pthread_mutex_lock(&table->lock);
    while (table->turn % 2 != mine) pthread_cond_wait(&table->turned, &table->lock);
    table->turn++;
    pthread_cond_signal(&table->turned);
    pthread_mutex_unlock(&table->lock);
  }
}
static void *takes_turns(void *table) {
  take_turns(table, 1);
  return table;
}
static void *adds(void *given) {
  struct table *table = given;
  pthread_barrier_wait(&table->met);
  for (int left = ADDS; left > 0; left--) {
    pthread_mutex_lock(&table->lock);
    table->sum++;
    pthread_mutex_unlock(&table->lock);
  }
  return NULL;
}
/* Only the instructions themselves wait for 64 bits. */
static void *waits_wide(void *given) {
  struct table *table = given;
  sem_post(&table->begun);
#ifdef __wasm__
  while (__atomic_load_n(&table->wide, __ATOMIC_SEQ_CST) == 0)
    __builtin_wasm_memory_atomic_wait64(&table->wide, 0, -1);
#endif
  return NULL;
}
static void wake_wide(struct table *table) {
#ifdef __wasm__
  if (__builtin_wasm_memory_atomic_wait64(&table->wide, 0, SOON_NS) != 2) give_up("wait64");
  __atomic_store_n(&table->wide, (long long)1 << 40, __ATOMIC_SEQ_CST);
  __builtin_wasm_memory_atomic_notify((int *)&table->wide, -1);
#endif
}
static void waits(char *room) {
  struct table *table = table_in(room);
  pthread_t other = begin(takes_turns, table, NULL);
  take_turns(table, 0);
  printf("the same table: %d\n", join(other) == table);
  printf("turns: %d\n", table->turn);
  pthread_t adders[ADDERS];
  for (int at = 0; at < ADDERS; at++) adders[at] = begin(adds, table, NULL);
  for (int at = 0; at < ADDERS; at++) join(adders[at]);
  printf("sum: %ld\n", table->sum);
  struct timespec end = soon();
  pthread_mutex_lock(&table->lock);
  int late = 0;
  while (!late) late = pthread_cond_timedwait(&table->turned, &table->lock, &end);
  pthread_mutex_unlock(&table->lock);
  printf("nobody comes: %d\n", late == ETIMEDOUT);
  other = begin(waits_wide, table, NULL);
  sem_wait(&table->begun);
  wake_wide(table);
  join(other);
  printf("64 bits: ok\n");
}

/* `stacks` */

enum { STACK = 1 << 20, OWN = 10000 };
static void *moves_its_own(void *given) {
  struct table *table = given;
  char own[OWN], back[OWN];
  int ends[2];
  memset(own, MARK, OWN);
  memset(back, 0, OWN);
  if ((uintptr_t)own < ABOVE) give_up("the stack is below 2 GiB");
  if (pipe(ends) < 0 || write(ends[1], own, OWN) != OWN) give_up("write");
  if (read(ends[0], back, OWN) != OWN || memcmp(own, back, OWN)) give_up("read");
  close(ends[0]);
  close(ends[1]);
  pthread_mutex_lock(&table->lock);
  table->sum++;
  pthread_mutex_unlock(&table->lock);
  return NULL;
}
static void stacks(char *room) {
  struct table *table = table_in(room);
  pthread_t threads[ADDERS];
  for (int at = 0; at < ADDERS; at++) {
    pthread_attr_t how;
    pthread_attr_init(&how);
    pthread_attr_setstack(&how, room + (at + 1) * STACK, STACK);
    threads[at] = begin(moves_its_own, table, &how);
  }
  for (int at = 0; at < ADDERS; at++) join(threads[at]);
  printf("stacks: %ld\n", table->sum);
}

/* `moves` */

enum { LONG = 8 << 20 };
static void fill(char *bytes, size_t size) {
  for (size_t at = 0; at < size; at++) bytes[at] = (char)(at * 31 + (at >> 13));
}
static void *sends(void *given) {
  struct table *table = given;
  for (size_t at = 0; at < LONG;) {
    ssize_t count = send(table->out, table->bytes + at, LONG - at, 0);
    if (count <= 0) give_up("send");
    at += (size_t)count;
  }
  close(table->out);
  return NULL;
}
static void moves(char *room) {
  struct table *table = table_in(room);
  char *from = room + 8 * MIB, *to = room + 24 * MIB;
  char *name = room + 4 * MIB;
  strcpy(name, "file");
  fill(from, LONG);
  int fd = open(name, O_CREAT | O_RDWR | O_TRUNC, 0644);
  if (fd < 0) give_up("open");
  struct iovec *parts = (struct iovec *)(room + 5 * MIB);
  parts[0] = (struct iovec){from, LONG / 2 + 3};
  parts[1] = (struct iovec){from + LONG / 2 + 3, LONG / 2 - 3};
  printf("written: %d\n", writev(fd, parts, 2) == LONG);
  printf("read: %d\n", pread(fd, to, LONG, 0) == LONG && !memcmp(from, to, LONG));
  close(fd);
  int *ends = (int *)(room + 6 * MIB);
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, ends) < 0) give_up("socketpair");
  memset(to, 0, LONG);
  table->bytes = from;
  table->out = ends[1];
  pthread_t sender = begin(sends, table, NULL);
  struct pollfd *asked = (struct pollfd *)(room + 7 * MIB);
  size_t got = 0;
  while (got < LONG) {
    *asked = (struct pollfd){.fd = ends[0], .events = POLLIN};
    if (poll(asked, 1, -1) != 1 || !(asked->revents & POLLIN)) give_up("poll");
    ssize_t count = recv(ends[0], to + got, LONG - got, 0);
    if (count <= 0) give_up("recv");
    got += (size_t)count;
  }
  join(sender);
  printf("received: %d\n", !memcmp(from, to, LONG));
}

/* `grows` */

static void *writes_when_told(void *given) {
  struct table *table = given;
  pthread_mutex_lock(&table->lock);
  sem_post(&table->begun);
  while (!table->bytes) pthread_cond_wait(&table->turned, &table->lock);
  pthread_mutex_unlock(&table->lock);
  if (write(table->out, table->bytes, 1000) != 1000) give_up("write");
  return NULL;
}
/* The other thread waits meanwhile, and then uses what has come behind the end that it knew. */
static void grows(char *room) {
  struct table *table = table_in(room);
  int ends[2];
  if (pipe(ends) < 0) give_up("pipe");
  table->out = ends[1];
  pthread_t other = begin(writes_when_told, table, NULL);
  sem_wait(&table->begun);
  char *more = take(512 * MIB);
  char *last = more + 512 * MIB - 1000;
  int zeros = 0;
  for (int at = 0; at < 1000; at++) zeros += last[at] == 0;
  memset(last, MARK, 1000);
  pthread_mutex_lock(&table->lock);
  table->bytes = last;
  pthread_cond_signal(&table->turned);
  pthread_mutex_unlock(&table->lock);
  char low[1000];
  if (read(ends[0], low, 1000) != 1000) give_up("read");
  join(other);
  printf("above 2.5 GiB: %d\n", (uintptr_t)last > ABOVE + ABOVE / 4);
  printf("zeros: %d\n", zeros);
  printf("the other wrote: %d\n", !memcmp(low, last, 1000));
}

/* `leaves` and `looks`. The room itself is large enough that both have it at one address. */

static void leaves(char *room) { memset(room, MARK, ROOM / 2); }
static void looks(char *room) {
  size_t left = 0;
  for (size_t at = 0; at < ROOM / 2; at++) left += room[at] != 0;
  printf("%zu bytes are not zero\n", left);
}

/* `starts` */

static void start(char *room, const char *program, const char *what) {
  char **words = (char **)room;
  char *text = room + 1024;
  words[0] = strcpy(text, program);
  words[1] = strcpy(text + 64, what);
  words[2] = NULL;
  pid_t *child = (pid_t *)(room + 2048);
  if ((errno = posix_spawnp(child, words[0], NULL, NULL, words, environ))) give_up(program);
  printf("%s ended: %d\n", program, status_of(*child));
}
static void starts(char *room) {
  memset(room + MIB, MARK, MIB);
  fflush(stdout);
  start(room, "high", "brief");
  start(room, "small", "brief");
  size_t kept = 0;
  for (size_t at = 0; at < MIB; at++) kept += room[MIB + at] == MARK;
  printf("kept: %d\n", kept == MIB);
}

int main(int count, char **args) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  const char *what = count > 1 ? args[1] : "";
  if (!strcmp(what, "brief")) return puts("high is here") < 0;
  if (!strcmp(what, "next")) {
    puts("high goes on as small");
    execlp("small", "small", "brief", NULL);
    give_up("exec");
  }
  static const struct {
    const char *name;
    void (*run)(char *);
  } all[] = {
      {"waits", waits},   {"stacks", stacks}, {"moves", moves},   {"grows", grows},
      {"leaves", leaves}, {"looks", looks},   {"starts", starts},
  };
  for (size_t at = 0; at < sizeof all / sizeof *all; at++) {
    if (strcmp(what, all[at].name)) continue;
    all[at].run(room_above());
    return 0;
  }
  return 2;
}
