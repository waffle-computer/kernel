/* Names of other computers, as the C library asks for them. On Linux: cc names.c && ./a.out find NAME PORT. */
#include "test.h"
#include <arpa/inet.h>
#include <netdb.h>
#include <netinet/in.h>
#include <sys/socket.h>

/* Prints each address of a name, or why there is none. */
static struct addrinfo *find(const char *name, const char *port, int family) {
  struct addrinfo hints = {.ai_family = family, .ai_socktype = SOCK_STREAM}, *all = 0;
  int error = getaddrinfo(name, port, &hints, &all);
  if (error) return printf("%s: %s\n", name, gai_strerror(error)), NULL;
  int count = 0;
  char last[64];
  for (struct addrinfo *one = all; one; one = one->ai_next, count++)
    getnameinfo(one->ai_addr, one->ai_addrlen, last, sizeof last, 0, 0, NI_NUMERICHOST);
  printf("%s: %d, the last is %s\n", name, count, last);
  return all;
}
/* Connects to a name and sends a byte there and back. */
static void reach(const char *name, const char *port) {
  struct addrinfo *to = find(name, port, AF_UNSPEC);
  if (!to) return;
  int fd = socket(to->ai_family, SOCK_STREAM, 0);
  char byte = 0;
  IS(connect(fd, to->ai_addr, to->ai_addrlen), 0);
  IS(write(fd, "x", 1), 1);
  IS(read(fd, &byte, 1), 1);
  IS(byte, 'x');
  close(fd);
  freeaddrinfo(to);
}
int main(int count, char **words) {
  const char *what = count > 1 ? words[1] : "";
  if (!strcmp(what, "find")) for (int i = 2; i < count; i++) find(words[i], "80", AF_UNSPEC);
  if (!strcmp(what, "reach")) reach(words[2], words[3]);
  /* So long a program waits for each of so many answers. */
  if (!strcmp(what, "time")) {
    double from = now();
    for (int i = 0; i < 100; i++) {
      struct addrinfo hints = {.ai_family = AF_INET, .ai_socktype = SOCK_STREAM}, *all;
      if (getaddrinfo(words[2], "80", &hints, &all)) failed++;
      else freeaddrinfo(all);
    }
    printf("%.2f ms each\n", (now() - from) / 100);
  }
  if (!failed) printf("names: right\n");
  return failed != 0;
}
