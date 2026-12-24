/* Prints lines with a y until nobody reads them, many at once as the real one does. */
#include <string.h>
#include <unistd.h>

int main(void) {
  char lines[16384];
  for (size_t at = 0; at < sizeof lines; at += 2) memcpy(lines + at, "y\n", 2);
  size_t at = 0;
  for (;;) {
    ssize_t count = write(1, lines + at, sizeof lines - at);
    if (count < 0) return 1;
    at = (at + (size_t)count) % sizeof lines;
  }
}
