/* busy WHAT [FD]: works until somebody ends it. */
#include "work.h"

int main(int count, char **args) {
  if (count > 2) work(args[1], atoi(args[2]));
  int ends[2];
  pipe(ends);
  puts("busy");
  fflush(stdout);
  work(args[1], ends[1]);
}
