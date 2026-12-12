"""Convert only the 12 Q5_1 expert-down tensors unsupported by Seppia.
Keep metadata, offsets (adjusted for new sizes) and untouched payloads bit-exact.
Uses bounded windows, so no complete dequantized model is required in RAM.
"""

import argparse
import os
import struct
import time

import numpy as np
from gguf import GGML_QUANT_SIZES, GGUFReader, dequantize, quantize
from gguf import GGMLQuantizationType as Q

from stage import CACHE, MODEL, SHA, check


def convert(src, dest, kind):
    check(src, SHA)
    start = time.monotonic()
    target = Q[kind]
    block, width = GGML_QUANT_SIZES[target]
    reader = GGUFReader(src)
    tensors = sorted(reader.tensors, key=lambda t: t.data_offset)
    with src.open("rb") as f:
        header = bytearray(f.read(reader.data_offset))
    pos = 0
    sizes = []
    changed = []
    for t in tensors:
        old = t.tensor_type
        n = t.n_bytes
        if old == Q.Q5_1:
            if not t.name.endswith(".ffn_down_exps.weight") or t.n_elements % block:
                raise ValueError(t.name)
            new = target
            changed.append(t.name)
            n = t.n_elements // block * width
        else:
            new = old
        # The last 12 bytes of each tensor descriptor are its type and relative payload offset.
        offset = t.field.offset + sum(p.nbytes for p in t.field.parts[:-2])
        if struct.unpack_from("<IQ", header, offset) != (int(old), t.data_offset - reader.data_offset):
            raise ValueError("unexpected descriptor " + t.name)
        struct.pack_into("<IQ", header, offset, int(new), pos)
        sizes.append(n)
        pos += n
        if pos % reader.alignment:
            raise ValueError("alignment")
    if len(changed) != 12:
        raise ValueError("unexpected model")
    tmp = dest.with_suffix(".part")
    error = power = 0
    with tmp.open("wb") as out, src.open("rb") as orig:
        out.write(header)
        for t, size in zip(tensors, sizes):
            orig.seek(t.data_offset)
            before = out.tell()
            left = t.n_bytes
            while left:
                chunk = orig.read(min(left, 24 * 131072))
                if not chunk:
                    raise EOFError(t.name)
                left -= len(chunk)
                if t.tensor_type == Q.Q5_1:
                    a = dequantize(np.frombuffer(chunk, dtype=np.uint8).reshape(-1, 24), Q.Q5_1)
                    buf = quantize(a, target)
                    b = dequantize(buf, target)
                    error += float(np.sum((a - b) ** 2, dtype=np.float64))
                    power += float(np.sum(a**2, dtype=np.float64))
                    out.write(buf.tobytes())
                else:
                    out.write(chunk)
            if out.tell() - before != size:
                raise ValueError("size mismatch")
            if t.name in changed:
                print(t.name, round(time.monotonic() - start, 1), flush=True)
    if tmp.stat().st_size != reader.data_offset + pos:
        raise ValueError("incomplete write")
    if not power or not 0 <= error / power < 0.05:
        raise ValueError("bad reconstruction")
    os.replace(tmp, dest)
    print("relative RMS error on converted tensors", round((error / power) ** 0.5, 7))
    print(dest, dest.stat().st_size)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--format", default="Q8_0", choices=["Q8_0", "Q5_0", "Q4_0"])
    args = p.parse_args()
    convert(CACHE / MODEL, CACHE / ("rosetta-compat-" + args.format + ".gguf"), args.format)
