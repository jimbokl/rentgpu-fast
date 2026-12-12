// CPU test of the host/device unpacker. Optional stdin mode emits raw float32.
#include "kernels/common/quant_blocks.cuh"
#include <cstdint>
#include <cstdio>

int main(int argc, char**) {
    using namespace seppia::kernels;
    BlockQ5_1 block{};
    float values[32];
    if (argc > 1) {
        while (std::fread(&block, sizeof(block), 1, stdin) == 1) {
            dequant_block(block, values);
            if (std::fwrite(values, sizeof(values), 1, stdout) != 1) return 2;
        }
        return std::ferror(stdin) ? 3 : 0;
    }
    block.scale = 0x3800;     // 0.5
    block.minimum = 0xc300;   // -3.5
    for (int bit = 0; bit < 32; ++bit) {
        for (int offset = 0; offset < 16; ++offset) {
            for (int i = 0; i < 4; ++i) block.high[i] = 0;
            block.high[bit / 8] = 1u << (bit % 8);
            for (int i = 0; i < 16; ++i) {
                block.packed[i] = ((i + offset) & 15) | (((15 - i + offset) & 15) << 4);
            }
            dequant_block(block, values);
            for (int i = 0; i < 32; ++i) {
                int lo = ((i < 16 ? i : 31 - i) + offset) & 15;
                if (values[i] != (lo + (i == bit ? 16 : 0)) * 0.5f - 3.5f) return 1;
            }
        }
    }
    puts("Q5_1 unpack passed for all high bits and nibble positions");
}
