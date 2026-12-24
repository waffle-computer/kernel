/* Several threads at one end of a connection. */
#include "common.h"
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>

enum { TAKERS = 2, WORDS = 1 << 20, MOST = 64, CUTS = 40, LOOKS = 200, WIDE = 16 * KIB };
static int ends[2];
static atomic_uchar seen[WORDS];
static atomic_int cuts, twice, is_over, looks, broken;
static _Atomic uint32_t taken;

static void on_signal(int signal) {}
static pthread_t start(void *(*work)(void *), void *arg) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, work, arg) != 0) give_up("pthread_create");
  return thread;
}
static void send_words(uint32_t from, int count) {
  uint32_t words[MOST];
  for (int at = 0; at < count; at++) words[at] = from + at;
  send_all(ends[1], words, count * sizeof *words);
}

/* Takes many words at once. A signal cuts that short, and what it has by then still counts. */
static void *takes(void *arg) {
  uint32_t words[MOST];
  for (;;) {
    ssize_t count = recv(ends[0], words, sizeof words, MSG_WAITALL);
    if (count == 0) return NULL;
    if (count < 0 && errno == EINTR) {
      cuts++;
      continue;
    }
    must(count, "recv");
    if (count < (ssize_t)sizeof words) cuts++;
    if (count % sizeof *words) broken++;
    for (size_t at = 0; at < count / sizeof *words; at++)
      if (words[at] >= WORDS || atomic_exchange(&seen[words[at]], 1)) twice++;
  }
}
/* No byte is lost or doubled when signals end the calls of two threads that read together. */
static void cut_short(void) {
  struct sigaction action = {.sa_handler = on_signal};
  sigemptyset(&action.sa_mask);
  sigaction(SIGUSR1, &action, NULL);
  connection("unix", ends);
  pthread_t threads[TAKERS];
  for (int at = 0; at < TAKERS; at++) threads[at] = start(takes, NULL);
  uint32_t sent = 0;
  for (int round = 0; cuts < CUTS && sent + MOST < WORDS; round++) {
    int count = 1 + round % 7;
    send_words(sent, count);
    sent += count;
    pthread_kill(threads[round % TAKERS], SIGUSR1);
    if (round % 3 == 0) rest(1);
  }
  shutdown(ends[1], SHUT_WR);
  for (int at = 0; at < TAKERS; at++) pthread_join(threads[at], NULL);
  uint32_t lost = 0;
  for (uint32_t at = 0; at < sent; at++) lost += !seen[at];
  printf("calls that a signal cut short: %d, lost %u, twice %d, broken %d\n", cuts >= CUTS, lost, twice, broken);
}

/* A look with MSG_PEEK gives one piece of the stream, although another thread takes from it at the same time. */
static void *looks_on(void *arg) {
  static uint32_t words[WIDE];
  while (!is_over) {
    uint32_t before = taken;
    ssize_t count = recv(ends[0], words, sizeof words, MSG_PEEK | MSG_DONTWAIT);
    if (count <= 0) continue;
    if (words[0] < before) broken++;
    for (size_t at = 1; at < count / sizeof *words; at++)
      if (words[at] != words[0] + at) {
        broken++;
        break;
      }
    if (count > 4 * KIB) looks++;
  }
  return NULL;
}
static void *reads_on(void *arg) {
  static uint32_t words[KIB];
  for (;;) {
    ssize_t count = recv(ends[0], words, sizeof words, 0);
    if (count == 0) return NULL;
    must(count, "recv");
    if (words[0] != taken) twice++;
    taken += count / sizeof *words;
  }
}
static void looked_at(void) {
  connection("unix", ends);
  pthread_t looker = start(looks_on, NULL), reader = start(reads_on, NULL);
  uint32_t sent = 0;
  for (int64_t until = now_ms() + PATIENCE_MS; looks < LOOKS && now_ms() < until; sent += MOST) send_words(sent, MOST);
  shutdown(ends[1], SHUT_WR);
  pthread_join(reader, NULL);
  is_over = 1;
  pthread_join(looker, NULL);
  printf("looks at more than 4 KiB: %d, broken %d, the reader has all in order: %d\n", looks >= LOOKS, broken,
         taken == sent && twice == 0);
}

/*
 * A wait keeps the time that it began with, although another thread changes that for the socket. The call wants two bytes
 * and one is there, so it waits when that one is taken.
 */
enum { FIRST_MS = 2000, LONG_AFTER_MS = 5 * FIRST_MS };
static _Atomic long result;
static atomic_int ends_now;
static void *waits(void *arg) {
  char two[2];
  result = recv(ends[0], two, sizeof two, MSG_WAITALL);
  ends_now = 1;
  return NULL;
}
static pthread_t begin_wait(void) {
  char look;
  ends_now = 0;
  tell(ends[1], 'x');
  pthread_t thread = start(waits, NULL);
  for (int64_t end = now_ms() + PATIENCE_MS; recv(ends[0], &look, 1, MSG_PEEK | MSG_DONTWAIT) > 0; rest(1))
    if (now_ms() > end) give_up("the first byte");
  return thread;
}
static void other_time(void) {
  connection("unix", ends);
  set_time(ends[0], SO_RCVTIMEO, FIRST_MS);
  pthread_t thread = begin_wait();
  set_time(ends[0], SO_RCVTIMEO, 0);
  for (int64_t until = now_ms() + LONG_AFTER_MS; !ends_now && now_ms() < until;) rest(1);
  printf("its time is over although there is none any more: %d, ", (int)ends_now);
  if (!ends_now) tell(ends[1], 'x');
  pthread_join(thread, NULL);
  printf("%ld byte\n", result);
  thread = begin_wait();
  set_time(ends[0], SO_RCVTIMEO, 1);
  rest(2 * AT_REST_MS);
  printf("one without a time goes on: %d, ", !ends_now);
  tell(ends[1], 'x');
  pthread_join(thread, NULL);
  printf("%ld bytes\n", result);
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "cut") == 0) cut_short();
  if (strcmp(scene, "looks") == 0) looked_at();
  if (strcmp(scene, "time") == 0) other_time();
  return 0;
}
