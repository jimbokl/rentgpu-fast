struct RETop16 {
    uint32_t best = 0;

    __device__ __forceinline__ void add(float score, bool valid, int tile, int col) {
        const uint32_t bits = __bfloat16_as_ushort(__float2bfloat16_rn(score));
        const uint32_t mag = bits & 0x7fffu;
        const uint32_t rank = (bits & 0x8000u) && mag ? (bits ^ 0xffffu) : (mag | 0x8000u);
        const uint32_t slot = 2 * (tile * 16 + col) + (bits >> 15);
        uint32_t x = valid && mag <= 0x7f80u ? (rank << 16) | (0xffffu - slot) : 0u;
#pragma unroll
        for (int k = 2; k <= 16; k *= 2) {
#pragma unroll
            for (int j = k / 2; j > 0; j /= 2) {
                const uint32_t y = __shfl_xor_sync(0xffffffffu, x, j, 16);
                const bool low = ((col & j) == 0) == ((col & k) == 0);
                x = low ? min(x, y) : max(x, y);
            }
        }
        best = max(best, x);
#pragma unroll
        for (int j = 8; j > 0; j /= 2) {
            const uint32_t other = __shfl_xor_sync(0xffffffffu, best, j, 16);
            best = (col & j) ? min(best, other) : max(best, other);
        }
    }

    __device__ __forceinline__ void store(int row, int col, float* scores, int32_t* ids) const {
        const uint32_t rank = best >> 16;
        const uint32_t slot = 0xffffu - (best & 0xffffu);
        const uint32_t bits = rank & 0x8000u ? ((rank & 0x7fffu) | ((slot & 1u) << 15))
                                             : (rank ^ 0xffffu);
        const int offset = (row * gridDim.x + blockIdx.x) * 16 + col;
        const uint32_t tile = (slot >> 5) * gridDim.x + blockIdx.x;
        ids[offset] = best ? static_cast<int32_t>(tile * 16 + ((slot >> 1) & 15u)) : 0x7fffffff;
        scores[offset] = best ? __uint_as_float(bits << 16) : -INFINITY;
    }
};
