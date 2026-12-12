## Seppia S4 vs REngine + Seppia S4

| Order | Client | Passed | Total s | p50 ms | p95 ms | Visible p50 ms | Decode tok/s | E2E tok/s | Cached % | Outside stream p50 ms |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| All | direct | 42/60 | 24.936 | 358.31 | 888.74 | 40.35 | 499.89 | 442.50 | 100.00 | 0.07 |
| All | rengine | 42/60 | 25.079 | 357.68 | 889.25 | 56.25 | 500.06 | 439.97 | 100.00 | 9.43 |
| First | direct | 21/30 | 13.844 | 379.69 | 925.01 | 96.90 | 500.79 | 398.51 | 100.00 | 0.06 |
| First | rengine | 21/30 | 13.692 | 378.82 | 909.99 | 88.88 | 502.58 | 402.93 | 100.00 | 9.52 |
| Second | direct | 21/30 | 11.092 | 292.36 | 832.73 | 3.13 | 498.99 | 497.39 | 100.00 | 0.07 |
| Second | rengine | 21/30 | 11.387 | 300.95 | 852.59 | 9.72 | 497.56 | 484.50 | 100.00 | 9.34 |

Identical visible answers in 60/60 pairs. Mean wall time change with REngine +2.39 ms per call, 95% paired bootstrap CI [+0.65, +4.34] ms.
