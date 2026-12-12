// Compare the two real GPU paths, including the BF16 rounding step.
#include "kernels/dense/dense.h"
#include <cuda_runtime.h>

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <random>
#include <stdexcept>
#include <vector>

namespace dense = seppia::kernels::dense;
using seppia::weights::Dense;
using seppia::weights::DenseFormat;

void check(cudaError_t result) {
    if (result != cudaSuccess) throw std::runtime_error(cudaGetErrorString(result));
}

struct Buffer {
    uint8_t* data{};
    size_t bytes;
    explicit Buffer(size_t size) : bytes(size) { check(cudaMalloc(&data, bytes)); }
    Buffer(const Buffer&) = delete;
    ~Buffer() { cudaFree(data); }
    void upload(const void* ptr) { check(cudaMemcpy(data, ptr, bytes, cudaMemcpyHostToDevice)); }
    std::vector<uint8_t> read() const {
        std::vector<uint8_t> v(bytes);
        check(cudaMemcpy(v.data(), data, bytes, cudaMemcpyDeviceToHost));
        return v;
    }
};

template <class Op>
float micros(Op op) {
    cudaEvent_t begin, end;
    check(cudaEventCreate(&begin));
    check(cudaEventCreate(&end));
    for (int i = 0; i < 10; ++i) op();
    check(cudaEventRecord(begin));
    for (int i = 0; i < 100; ++i) op();
    check(cudaEventRecord(end));
    check(cudaEventSynchronize(end));
    float ms = 0;
    check(cudaEventElapsedTime(&ms, begin, end));
    check(cudaEventDestroy(begin));
    check(cudaEventDestroy(end));
    return ms * 10;
}

void run(int rows, int cols, bool split, bool mapped) {
    const int stride = (rows + 15) / 16 * 16;
    const int blocks = rows * cols / 32;
    std::mt19937 rng(3090);
    std::vector<uint8_t> storage(34 * blocks);
    std::vector<int32_t> remap(rows);
    for (int r = 0; r < rows; ++r) remap[r] = rows - r - 1;
    for (int b = 0; b < blocks; ++b) {
        const uint16_t scale = (b % 17 == 0 ? 0 : (rng() % 0x4800) | (rng() & 0x8000));
        std::memcpy(&storage[split ? blocks * 32 + 2 * b : b * 34], &scale, 2);
        for (int j = 0; j < 32; ++j) {
            storage[(split ? b * 32 : b * 34 + 2) + j] = b < cols / 32 ? 0 : rng() & 255;
        }
    }

    Buffer input(storage.size()), indices(rows * sizeof(int32_t)), mid(2 * rows * cols);
    Buffer before(stride * cols), after(stride * cols);
    Buffer old_scale(stride * sizeof(float)), new_scale(stride * sizeof(float));
    input.upload(storage.data());
    indices.upload(remap.data());
    for (auto buf : {&before, &old_scale}) check(cudaMemset(buf->data, 0x55, buf->bytes));
    for (auto buf : {&after, &new_scale}) check(cudaMemset(buf->data, 0xaa, buf->bytes));
    Dense w{};
    w.data = input.data;
    w.scales = split ? input.data + 32 * blocks : nullptr;
    w.row_map = mapped ? reinterpret_cast<int32_t*>(indices.data) : nullptr;
    w.rows = rows;
    w.cols = cols;
    w.format = DenseFormat::q8_0;
    auto reference = [&] {
        dense::dequant_rows(w, mid.data, nullptr);
        dense::quantize_act_int8(mid.data, 1, rows, stride, cols, reinterpret_cast<int8_t*>(before.data),
                                 reinterpret_cast<float*>(old_scale.data), nullptr);
    };
    auto fused = [&] {
        dense::requantize_q8_int8(w, stride, reinterpret_cast<int8_t*>(after.data),
                                  reinterpret_cast<float*>(new_scale.data), nullptr);
    };
    reference();
    fused();
    if (before.read() != after.read() || old_scale.read() != new_scale.read())
        throw std::runtime_error("INT8 values or FP32 scales differ");
    if (rows >= 512) {
        const float a = micros(reference), b = micros(fused);
        const float c = micros(fused), d = micros(reference);
        std::printf("%dx%d split=%d old=%.2fus fused=%.2fus speedup=%.3fx\n",
                    rows, cols, split, (a + d) / 2, (b + c) / 2, (a + d) / (b + c));
    }
}

int main() {
    for (int width : {2048, 2304, 3072, 4096}) {
        for (bool split : {false, true}) {
            for (bool mapped : {false, true}) run(33, width, split, mapped);
            run(4096, width, split, false);
        }
    }
    std::puts("24/24 exact on device");
}
