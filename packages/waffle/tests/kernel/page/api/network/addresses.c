/* Prints every address of a name in the order in which `getaddrinfo` has them. On Linux: cc addresses.c && ./a.out localhost. */
#include <netdb.h>
#include <stdio.h>
#include <sys/socket.h>

int main(int argc, char **argv) {
  struct addrinfo hints = {.ai_family = AF_UNSPEC, .ai_socktype = SOCK_STREAM}, *all;
  char text[64];
  if (argc != 2) return 2;
  int error = getaddrinfo(argv[1], NULL, &hints, &all);
  if (error) return puts(gai_strerror(error)), 1;
  for (struct addrinfo *one = all; one; one = one->ai_next) {
    if (getnameinfo(one->ai_addr, one->ai_addrlen, text, sizeof text, NULL, 0, NI_NUMERICHOST)) return 1;
    puts(text);
  }
  freeaddrinfo(all);
  return 0;
}
