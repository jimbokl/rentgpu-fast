#include "models/common/dflash2_kernels.cu"
#include "kernels/moe/up.cu"

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <random>
#include <stdexcept>
#include <vector>

template <class T> T *upload(std::vector<T> &data) {
    T *dev{};
    CUDA_CHECK(cudaMalloc(&dev, data.size() * sizeof(T)));
    CUDA_CHECK(cudaMemcpy(dev, data.data(), data.size() * sizeof(T), cudaMemcpyHostToDevice));
    return dev;
}

namespace seppia::kernels::moe {
__global__ void compare_rows(const uint32_t *input, unsigned *errors) {
    REGrid::shared().init();
    __syncthreads();
    const int row = blockIdx.x * (blockDim.x / 64) + threadIdx.x / 64;
    const auto *data = input + row * 220;
    const int sb = (threadIdx.x / 8) % 8;
    const int lane = threadIdx.x % 8;
    const auto ref = decode_sb_lane<weights::ExpertFormat::iq3_s>(data, sb, lane);
    const auto cur = REGrid::shared().decode(data, sb, lane);
    bool same = __float_as_uint(ref.d) == __float_as_uint(cur.d) &&
                __float_as_uint(ref.mn) == __float_as_uint(cur.mn);
    for (int j = 0; j < 8; ++j)
        same &= ref.w[j] == cur.w[j];
    if (!same)
        atomicAdd(errors, 1u);
}
} // namespace seppia::kernels::moe

void check_moe() {
    std::mt19937 rng(3090);
    constexpr int n = 4096;
    std::vector<uint32_t> data(n * 220);
    for (auto &x : data)
        x = rng();
    auto *bytes = reinterpret_cast<uint8_t *>(data.data());
    for (int j = 0; j < n * 8; ++j) {
        bytes[j * 110 + 1] = 18 + j % 32;
        for (int k = 0; k < 32; ++k)
            bytes[j * 110 + 74 + k] = static_cast<uint8_t>(j + k);
    }
    auto *input = upload(data);
    std::vector<unsigned> errors(1, 0);
    auto *dev_errors = upload(errors);
    seppia::kernels::moe::compare_rows<<<n / 8, 512>>>(input, dev_errors);
    CUDA_CHECK(cudaGetLastError());
    CUDA_CHECK(cudaMemcpy(errors.data(), dev_errors, sizeof(unsigned), cudaMemcpyDeviceToHost));
    if (errors.front())
        throw std::runtime_error("IQ3_S unpacking mismatch");
    CUDA_CHECK(cudaFree(dev_errors));
    CUDA_CHECK(cudaFree(input));
    std::puts("4096 IQ3_S rows match");
}

int main() {
    check_moe();
    using namespace seppia::dflash2;
    constexpr int vocab = 248320, width = 2048, m = 7;
    std::mt19937 gen(731);
    std::vector<uint8_t> weights(vocab * 8 * 210);
    for (auto &q : weights)
        q = gen();
    for (int i = 0; i < vocab * 8; i++) {
        weights[i * 210 + 208] = gen();
        weights[i * 210 + 209] = 20 + gen() % 20;
    }
    std::vector<int32_t> perm(vocab), q(m * width / 4);
    std::vector<float> d(m * width / 32);
    for (int i = 0; i < vocab; i++)
        perm[i] = (i * 103 + 3) % vocab;
    for (auto &x : q)
        x = gen();
    for (auto &x : d)
        x = (gen() % 1000) * 0.0001f;
    std::fill_n(d.begin(), width / 32, 0.f);
    auto *w = upload(weights);
    auto *ids = upload(perm);
    auto *qs = upload(q);
    auto *ds = upload(d);
    const int count = m * 512 * 16;
    std::vector<float> old_score(count), new_score(count);
    std::vector<int32_t> old_id(count), new_id(count);
    auto *val = upload(old_score);
    auto *idx = upload(old_id);
    cudaEvent_t a, b;
    CUDA_CHECK(cudaEventCreate(&a));
    CUDA_CHECK(cudaEventCreate(&b));
    for (int v : {16, 31, 513, 8193, 65536, 98304, 151552, vocab}) {
        for (bool gather : {false, true}) {
            const int blocks = q6k_topk_blocks(v);
            auto launch = [&](bool fast) {
                using namespace seppia::dflash2::kernels;
                auto fn = fast ? (gather ? launch_q6k_topk_cpasync_g<m, 1, true, true>
                                         : launch_q6k_topk_cpasync_g<m, 1, false, true>)
                               : (gather ? launch_q6k_topk_cpasync_g<m, 1, true>
                                         : launch_q6k_topk_cpasync_g<m, 1, false>);
                fn(dim3(blocks), nullptr, w, gather ? ids : nullptr, width, v, 16, qs, ds, val, idx);
            };
            auto size = m * blocks * 16 * sizeof(int);
            launch(false);
            CUDA_CHECK(cudaMemcpy(old_score.data(), val, size, cudaMemcpyDeviceToHost));
            CUDA_CHECK(cudaMemcpy(old_id.data(), idx, size, cudaMemcpyDeviceToHost));
            CUDA_CHECK(cudaMemset(val, 0x55, size));
            CUDA_CHECK(cudaMemset(idx, 0x55, size));
            launch(true);
            CUDA_CHECK(cudaMemcpy(new_score.data(), val, size, cudaMemcpyDeviceToHost));
            CUDA_CHECK(cudaMemcpy(new_id.data(), idx, size, cudaMemcpyDeviceToHost));
            if (std::memcmp(old_score.data(), new_score.data(), size) ||
                std::memcmp(old_id.data(), new_id.data(), size)) {
                for (int i = 0; i < m * blocks * 16; i++)
                    if (std::memcmp(&old_score[i], &new_score[i], sizeof(float)) ||
                        old_id[i] != new_id[i]) {
                        printf("diff vocab=%d gather=%d i=%d %f %f %d %d\n", v, gather, i, old_score[i],
                               new_score[i], old_id[i], new_id[i]);
                        break;
                    }
                return 1;
            }
            if (v < 65536)
                continue;
            auto time = [&](bool fast) {
                for (int it = 0; it < 5; it++)
                    launch(fast);
                CUDA_CHECK(cudaEventRecord(a));
                for (int it = 0; it < 100; it++)
                    launch(fast);
                CUDA_CHECK(cudaEventRecord(b));
                CUDA_CHECK(cudaEventSynchronize(b));
                float ms;
                CUDA_CHECK(cudaEventElapsedTime(&ms, a, b));
                return ms * 10.f;
            };
            float x = time(false), y = time(true), z = time(true), u = time(false);
            printf("V=%d gather=%d old=%.1fus new=%.1fus %.3fx\n", v, gather, (x + u) * 0.5,
                   (y + z) * 0.5, (x + u) / (y + z));
            fflush(stdout);
        }
    }
    puts("16/16 bit exact");
}
