/* The memory of a program grows while one of its calls waits, and the call still writes to the right place. */
#include "common.h"
#include <signal.h>

enum { MUCH = 24 << 20 };
static int asks[2], data[2];
static volatile sig_atomic_t grown, is_calling;

static void on_signal(int signal) {
  (void)signal;
  if (grown || !is_calling) return;
  volatile char *more = malloc(MUCH);
  for (int at = 0; at < MUCH; at += 4096) more[at] = 1;
  more[MUCH - 1] = 1;
  grown = more[MUCH - 1];
  if (write(asks[1], "g", 1) != 1) _exit(FAULT);
}
static size_t pages(void) {
#ifdef __wasm__
  return __builtin_wasm_memory_size(0);
#else
  return grown ? 1 : 0;
#endif
}
static void waits_in(char **args) {
  int is_poll = strcmp(args[0], "poll") == 0;
  two_ends(asks);
  two_ends(data);
  char *place = malloc(16);
  memset(place, '-', 16);
  size_t before = pages();
  struct sigaction action = {.sa_handler = on_signal, .sa_flags = SA_RESTART};
  sigaction(SIGUSR1, &action, NULL);
  pid_t child = checked(fork());
  if (child != 0) {
    /* It sends once the child waits, until the handler says that the memory has grown, and only then the byte. */
    expect(asks[0], 'c');
    state_until(proc_path(child, "stat"), 'S');
    struct pollfd told = {asks[0], POLLIN, 0};
    while (poll(&told, 1, 5) == 0) send_to(child, SIGUSR1);
    expect(asks[0], 'g');
    state_until(proc_path(child, "stat"), 'S');
    tell(data[1], 'x');
    puts(end_of(child));
    return;
  }
  struct pollfd *wait = malloc(sizeof *wait);
  *wait = (struct pollfd){data[0], POLLIN, 0};
  int result = 0;
  tell(asks[1], 'c');
  is_calling = 1;
  if (is_poll)
    while ((result = poll(wait, 1, PATIENCE_MS)) < 0 && errno == EINTR) continue;
  ssize_t count = read(data[0], place + 8, 1);
  printf("grown in the call: %d, poll %d says %d, read %zd: %.16s\n", pages() > before, result, wait->revents == (is_poll ? POLLIN : 0),
         count, place);
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"in", waits_in}, {0}}, args);
}
