/**
 * Log reads of the partner contracts in block ranges a public RPC accepts.
 *
 * Rules this file encodes:
 * - Public RPCs refuse eth_getLogs over long ranges (publicnode: "exceed maximum block range: 50000"), and Arbitrum
 *   makes about 345,000 blocks a day. So a read from the contract's deploy block to the head is split into ranges of
 *   at most PARTNER_LOG_RANGE blocks; a refused range is halved down to MIN_RANGE before the error is thrown.
 * - Without a `fromBlock`, the read starts at the contract's deploy block when deployments.ts knows it, else block 0.
 * - At most CONCURRENCY ranges are in flight, and the logs come back in chain order.
 */

import type { Address, Client } from "viem";
import { getBlockNumber, getChainId, getLogs } from "viem/actions";
import { partnerDeployBlock } from "./deployments";

/** Blocks per eth_getLogs (publicnode allows 50,000 inclusive). */
export const PARTNER_LOG_RANGE = 45_000n;
const MIN_RANGE = 1_000n;
const CONCURRENCY = 4;

type GetLogsArgs = Parameters<typeof getLogs>[1];
type Log = Awaited<ReturnType<typeof getLogs>>[number];

/** Where a read of `address`'s logs starts: the given block, else its deploy block, else 0. */
export async function partnerLogsStart(client: Client, address: Address, fromBlock?: bigint): Promise<bigint> {
  if (fromBlock !== undefined) return fromBlock;
  const chainId = client.chain?.id ?? (await getChainId(client));
  return partnerDeployBlock(chainId, address) ?? 0n;
}

/**
 * `getLogs` over [fromBlock, toBlock] in ranges of at most `range` blocks. `args` is viem's getLogs input without
 * fromBlock/toBlock; the result is typed by the caller (same shape viem returns for that event).
 */
export async function getPartnerLogs<T = Log>(
  client: Client,
  args: Omit<GetLogsArgs, "fromBlock" | "toBlock" | "blockHash">,
  window: { fromBlock?: bigint; toBlock?: bigint },
  range: bigint = PARTNER_LOG_RANGE,
): Promise<T[]> {
  const address = (args as { address: Address }).address;
  const from = await partnerLogsStart(client, address, window.fromBlock);
  const to = window.toBlock ?? (await getBlockNumber(client, { cacheTime: 0 }));
  if (to < from) return [];

  const ranges: [bigint, bigint][] = [];
  for (let a = from; a <= to; a += range) ranges.push([a, a + range - 1n < to ? a + range - 1n : to]);

  const read = async (a: bigint, b: bigint): Promise<Log[]> => {
    try {
      return await getLogs(client, { ...(args as object), fromBlock: a, toBlock: b } as GetLogsArgs);
    } catch (e) {
      if (b - a + 1n <= MIN_RANGE) throw e;
      const mid = a + (b - a) / 2n;
      return [...(await read(a, mid)), ...(await read(mid + 1n, b))];
    }
  };

  const out: Log[][] = new Array(ranges.length);
  let next = 0;
  const worker = async () => {
    while (next < ranges.length) {
      const i = next++;
      out[i] = await read(...ranges[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ranges.length) }, worker));
  return out.flat() as T[];
}
