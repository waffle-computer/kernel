/* The subscriptions alone exceed a thread's 64 KiB stack. Only the last pipe has data. */
#include <pthread.h>
#include <sys/select.h>
#include "../processes/common.h"

enum { COUNT = 900, STACK = 64 * 1024, MARK = 0xa5 };
static _Alignas(16) unsigned char memory[2 * STACK];
static struct pollfd list[COUNT];

static void *ready(void *unused) {
  int empty[2], full[2];
  two_ends(empty);
  two_ends(full);
  tell(full[1], 'x');
  fd_set readers;
  FD_ZERO(&readers);
  for (int i = 0; i < COUNT; i++) {
    int fd = must(dup(i == COUNT - 1 ? full[0] : empty[0]), "dup");
    if (fd >= FD_SETSIZE) _exit(FAULT);
    list[i] = (struct pollfd){.fd = fd, .events = POLLIN};
    FD_SET(fd, &readers);
  }
  int last = list[COUNT - 1].fd;
  int count = must(poll(list, COUNT, 0), "poll");
  printf("poll: %d, last readable: %d\n", count, !!(list[COUNT - 1].revents & POLLIN));
  struct timeval now = {0};
  count = must(select(last + 1, &readers, NULL, NULL, &now), "select");
  printf("select: %d, last readable: %d\n", count, !!FD_ISSET(last, &readers));
  return unused;
}

int main(void) {
  pthread_t thread;
  pthread_attr_t attr;
  memset(memory, MARK, STACK);
  if (pthread_attr_init(&attr) || pthread_attr_setstack(&attr, memory + STACK, STACK)) return 1;
  if (pthread_create(&thread, &attr, ready, NULL)) return 2;
  pthread_attr_destroy(&attr);
  if (pthread_join(thread, NULL)) return 3;
  for (int i = 0; i < STACK; i++)
    if (memory[i] != MARK) return 4;
  puts("memory below the stack intact");
  return 0;
}
