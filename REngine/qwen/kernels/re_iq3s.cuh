struct REGrid {
    __device__ __forceinline__ static REGrid& shared() {
        __shared__ REGrid table;
        return table;
    }

    uint32_t values[512];
    uint32_t negative[16];

    __device__ __forceinline__ void init() {
        for (int i = threadIdx.x; i < 512; i += blockDim.x)
            values[i] = kernels::iq::iq3s_grid[i];
        if (threadIdx.x < 16) {
            uint32_t s = 0;
#pragma unroll
            for (int i = 0; i < 4; ++i)
                if (threadIdx.x & (1u << i)) s |= 255u << (8 * i);
            negative[threadIdx.x] = s;
        }
    }

    __device__ __forceinline__ DecodedHalfRow<weights::ExpertFormat::iq3_s>
    decode(const uint32_t* row, int sb, int lane) const {
        DecodedHalfRow<weights::ExpertFormat::iq3_s> r;
        const auto* b = reinterpret_cast<const uint8_t*>(row) + 110 * sb;
        const auto* q = reinterpret_cast<const uint16_t*>(b + 2 + lane * 8);
        const uint32_t hi = b[66 + lane];
        const uint32_t signs = iq_ld_u32_b2(b + 74 + lane * 4);
        const float d = quant_f16_to_f32(*reinterpret_cast<const uint16_t*>(b));
        const int scale = (b[106 + lane / 2] >> (4 * (lane & 1))) & 15;
        r.mn = r.d = d * static_cast<float>(2 * scale + 1);
#pragma unroll
        for (int j = 0; j < 8; ++j) {
            const unsigned lo = (q[j / 2] >> (8 * (j & 1))) & 255u;
            const uint32_t g = values[lo | ((hi << (8 - j)) & 256u)];
            const uint32_t mask = negative[(signs >> (4 * j)) & 15];
            r.w[j] = static_cast<int32_t>((g ^ mask) + (mask & 0x01010101u));
        }
        return r;
    }
};
