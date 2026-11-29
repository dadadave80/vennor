# Solar optimizer runs for the UHI11 deployment

Measured on 29 November 2026 at source revision `63afa747bb874d1a80de1a6cec372f7ea24c99d4`. For the final deployment’s runtime-gas objective, use **1,500 optimizer runs**. This setting attained the lowest measured gas on all four paired settlement scenarios, standalone settlement, the tested LP deposit and the full exit. Compared with 200 runs, it saves 2,164 gas per crossed settlement and 993 per standalone settlement.

A follow-up benchmark added 13 settings to the initial 45. The additional settings of 1,100, 1,200, 1,250, 1,300, 1,350, 1,400 and 1,450 used more gas on crossed settlement. The settings of 1,550, 1,750 and 5,100 tied 1,500 on every measured runtime call. At 5,250, 5,500 and 5,750, crossed settlement cost 36 gas more. These are sampled results for this source revision. In an isolated checkout compiled at 1,500 runs, all 122 Solidity tests and all seven SDK intent tests passed after regenerating the compiler-dependent SDK vectors.

## Measurement

Solar 0.3.1 at `a849fe3d`, Foundry 1.10.1, Cancun, optimizer enabled, via IR, metadata bytecode hash disabled. The 200-run standard JSON build reproduced creation and runtime artifact bytes for all nine distinct deployment targets. The initial sweep in the table covered 45 settings. Each row groups the sampled settings that produced identical creation and runtime bytes across all nine targets. The gas benchmark ran once per distinct bytecode set with a fixed 200-run caller, PoolManager and fixture tokens. Only Vennor creation code changed between runs. Hook salts were mined for each build outside the measured calls.

The fresh deployment column adds CREATE execution for the factory and its three deployers to the measured factory call creating and seeding the pair. The pair column shows that call alone. Settlement columns measure clearinghouse calls in the four paired benchmark scenarios and the standalone scenario. LP columns measure a proportional second deposit and a full in-kind exit after swap fees accrue. All numbers are local call execution gas before transaction-level refunds. They exclude transaction intrinsic gas, L1 data fees, ancillary demo asset/oracle deployment and setup transactions. Actual Unichain fees will vary.

| Sampled runs | Fresh deployment | Pair only | Crossed | Crossing disabled | Same direction enabled | Same direction disabled | Standalone | Deposit | Exit |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 0, 1, 2, 5, 10, 25, 50, 60, 64, 65 | 15,726,360 | 8,152,511 | 1,606,127 | 1,601,851 | 1,547,339 | 1,547,293 | 868,172 | 121,826 | 502,744 |
| 70, 75, 80, 85, 90, 95, 100, 150, 199 | 15,728,700 | 8,153,119 | 1,606,127 | 1,601,851 | 1,547,339 | 1,547,293 | 868,172 | 121,826 | 502,744 |
| 200, 201, 220 | 16,359,940 | 8,288,318 | 1,592,272 | 1,588,631 | 1,533,624 | 1,533,556 | 861,256 | 120,869 | 500,229 |
| 250 | 16,392,328 | 8,305,352 | 1,592,208 | 1,588,567 | 1,533,560 | 1,533,492 | 861,224 | 120,869 | 500,229 |
| 300 | 16,465,620 | 8,335,845 | 1,591,866 | 1,588,225 | 1,533,218 | 1,533,150 | 861,053 | 120,788 | 500,171 |
| 350 | 16,460,005 | 8,336,677 | 1,591,725 | 1,588,084 | 1,533,077 | 1,533,009 | 861,016 | 120,776 | 500,225 |
| 400, 450, 500 | 16,719,697 | 8,466,184 | 1,591,251 | 1,587,610 | 1,532,603 | 1,532,535 | 860,779 | 120,722 | 500,171 |
| 600 | 16,725,873 | 8,469,140 | 1,591,251 | 1,587,610 | 1,532,603 | 1,532,535 | 860,802 | 120,722 | 500,171 |
| 750 | 16,769,795 | 8,497,478 | 1,590,613 | 1,587,016 | 1,531,987 | 1,531,919 | 860,494 | 120,634 | 500,127 |
| 1000 | 16,781,939 | 8,503,323 | 1,590,528 | 1,586,931 | 1,531,902 | 1,531,834 | 860,473 | 120,634 | 500,127 |
| 1500 | 16,862,960 | 8,543,757 | 1,590,108 | 1,586,533 | 1,531,516 | 1,531,448 | 860,263 | 120,612 | 500,127 |
| 2000, 3000, 4000, 5000 | 16,862,960 | 8,543,757 | 1,590,108 | 1,586,533 | 1,531,516 | 1,531,448 | 860,263 | 120,612 | 500,127 |
| 6000 | 16,876,253 | 8,550,139 | 1,590,144 | 1,586,569 | 1,531,540 | 1,531,472 | 860,281 | 120,616 | 500,131 |
| 7500, 8500, 9999 | 16,890,431 | 8,557,031 | 1,590,144 | 1,586,569 | 1,531,540 | 1,531,472 | 860,281 | 120,616 | 500,131 |
| 10000, 20000, 100000, 1000000, 4294967295 | 16,964,730 | 8,582,964 | 1,590,144 | 1,586,569 | 1,531,540 | 1,531,472 | 860,281 | 120,616 | 500,131 |

At one run the unchanged Solidity suite passed 121 of 122 tests against the recorded 200-run SDK vectors. Changing the hook bytecode changes its CREATE2 address, pool ID and signed intent digests. In an isolated checkout with regenerated vectors, all 122 Solidity tests and all seven SDK intent tests passed. Recheck the measurements, mine the final hook salt and regenerate the address-bound evidence against the final edited sources before broadcasting.
