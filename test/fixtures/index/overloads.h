#pragma once

namespace sample {
inline int clampScore(int value) { return value < 0 ? 0 : value; }
inline double clampScore(double value) { return value < 0.0 ? 0.0 : value; }
}
