# Local benchmark

Started 2026-12-03T09:44:09.927Z

Milliseconds. Attempt rows report claim-to-end time.

| Scenario | n | p50 | p95 | p99 | Queue p95 |
|---|---:|---:|---:|---:|---:|
| parallel/1 | 10 | 10643.68 | 11090.01 | 11252.42 | — |
| parallel/1/attempt | 40 | 2596.50 | 2725.45 | 2835.87 | 8042.15 |
| parallel/4 | 10 | 3410.91 | 3840.40 | 4033.94 | — |
| parallel/4/attempt | 40 | 2967.00 | 3534.55 | 3644.70 | 281.90 |
| 100-jobs | 1 | 34462.37 | 34462.37 | 34462.37 | — |
| 100-jobs/attempt | 100 | 1315.00 | 1525.00 | 1578.51 | 31435.90 |
| steady | 10 | 1189.78 | 1479.03 | 1486.10 | — |
| steady/attempt | 10 | 953.50 | 1222.95 | 1233.39 | 88.20 |
| cache/cold | 10 | 2132.30 | 2358.39 | 2386.02 | — |
| cache/cold/attempt | 10 | 1833.50 | 1900.40 | 1932.08 | 345.75 |
| cache/warm | 10 | 1443.71 | 1665.25 | 1691.32 | — |
| cache/warm/attempt | 10 | 1218.00 | 1336.40 | 1368.08 | 167.85 |
| submit/1 | 10 | 109.37 | 115.38 | 115.83 | — |
| status/1 | 10 | 1.64 | 2.68 | 2.85 | — |
| submit/10 | 100 | 264.39 | 311.40 | 340.04 | — |
| status/10 | 100 | 4.20 | 6.62 | 12.24 | — |
| submit/50 | 500 | 1312.02 | 1585.68 | 1857.16 | — |
| status/50 | 500 | 15.21 | 19.22 | 20.24 | — |
| worker-kill-scheduler-restart | 1 | 3720.56 | 3720.56 | 3720.56 | — |
| cancel-queued | 1 | 8.87 | 8.87 | 8.87 | — |
| api-restart | 1 | 638.86 | 638.86 | 638.86 | — |
| cancel-under-load | 1 | 1345.44 | 1345.44 | 1345.44 | — |
| postgres-restart | 1 | 740.89 | 740.89 | 740.89 | — |
| object-store-outage | 1 | 1290.16 | 1290.16 | 1290.16 | — |

Median parallel speedup: 3.12×
Median warm-cache time saved: 688.59 ms.
