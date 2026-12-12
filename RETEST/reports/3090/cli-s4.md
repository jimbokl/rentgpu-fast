## Seppia S4 vs REngine + Seppia S4

| Order | Client | Passed | Total s | p50 ms | p95 ms | Visible p50 ms | Decode tok/s | E2E tok/s | Cached % | Outside stream p50 ms |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| All | direct | 42/60 | 27.691 | 394.97 | 911.85 | 51.27 | 496.87 | 398.47 | 78.70 | 0.06 |
| All | rengine | 42/60 | 28.241 | 372.47 | 1067.77 | 45.70 | 500.83 | 390.71 | 71.30 | 9.31 |
| First | direct | 21/30 | 16.722 | 492.17 | 941.80 | 150.11 | 488.54 | 329.93 | 57.40 | 0.06 |
| First | rengine | 21/30 | 17.037 | 481.00 | 1200.97 | 156.55 | 497.02 | 323.83 | 42.60 | 9.33 |
| Second | direct | 21/30 | 10.969 | 288.41 | 819.85 | 3.16 | 505.50 | 502.96 | 100.00 | 0.06 |
| Second | rengine | 21/30 | 11.204 | 297.83 | 838.77 | 9.60 | 504.70 | 492.42 | 100.00 | 9.27 |

Identical visible answers in 60/60 pairs. Mean wall time change with REngine +9.16 ms per call, 95% paired bootstrap CI [-26.06, +45.24] ms.
