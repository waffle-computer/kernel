/* Sleep for longer than a JavaScript timer can. */
#include <time.h>
int main(void) {
  struct timespec years = {.tv_sec = 300000000};
  return nanosleep(&years, NULL);
}
