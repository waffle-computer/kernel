#include <iostream>

extern "C" int round_trip(int);

int main(int argc, char **) {
  try {
    throw round_trip(argc);
  } catch (int value) {
    std::cout << "caught " << round_trip(value + 1) << '\n';
  }
}
