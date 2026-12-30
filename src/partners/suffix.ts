/**
 * The partner code a paying call carries (core/docs/partners-spec.md §1.1, §3.1, §3.2 step 4).
 *
 * Bytes, exactly ox's `Attribution.toDataSuffix` for ERC-8021 schema 1 (tested against ox):
 *   registry (20 B) ‖ registry chain id (big-endian, minimal) ‖ its length (1 B) ‖ code (ASCII) ‖ code length (1 B)
 *   ‖ 0x01 ‖ 0x80218021802180218021802180218021
 * appended right after the paying call's canonical ABI encoding. One code per suffix.
 *
 * Reading rules (money depends on them, each is tested):
 * - A suffix is read only where it must start (right after the call's encoding), never "anywhere in the data", so a
 *   title or terms text ending in marker bytes is never taken for a code.
 * - Up to 3 suffixes in a row are followed (a wallet may append its own after ours); the first that is ours wins.
 * - An unknown schema id ends the search: its length can't be known.
 * - Ours = schema 1, our registry address and chain id, exactly one code, and that code passes the format rule.
 */

import { bytesToHex, getAddress, type Address, type Hex } from "viem";
import type { PartnerRegistry } from "./deployments";

/** The code format of PartnerCodes (spec §1.1, §9): 3–20 of a-z 0-9 -, letter or digit at both ends, no "--". */
export const PARTNER_CODE_PATTERN = /^(?=.{3,20}$)[a-z0-9]+(-[a-z0-9]+)*$/;

/** The ERC-8021 marker that ends every attribution suffix. */
export const ERC8021_MARKER: Hex = "0x80218021802180218021802180218021";

const MARKER = new Uint8Array([0x80, 0x21, 0x80, 0x21, 0x80, 0x21, 0x80, 0x21, 0x80, 0x21, 0x80, 0x21, 0x80, 0x21, 0x80, 0x21]);
const MAX_SUFFIXES = 3;

/** Whether `code` has the format PartnerCodes accepts (reserved words are checked on-chain by `check`). */
export function isPartnerCodeFormat(code: string): boolean {
  return PARTNER_CODE_PATTERN.test(code);
}

/**
 * The bytes zen.land appends to a paying call for `code` (lower-case hex). Throws on a code with a bad format.
 * The partner program is not live on any mainnet yet.
 */
export function partnerSuffix(code: string, registry: PartnerRegistry): Hex {
  if (!isPartnerCodeFormat(code)) throw new Error(`not a partner code: ${JSON.stringify(code)}`);
  if (!Number.isSafeInteger(registry.chainId) || registry.chainId <= 0) throw new Error("bad registry chain id");
  let chainIdHex = registry.chainId.toString(16);
  if (chainIdHex.length % 2) chainIdHex = `0${chainIdHex}`;
  const byte = (n: number) => n.toString(16).padStart(2, "0");
  const codeHex = [...code].map((c) => byte(c.charCodeAt(0))).join("");
  return `0x${getAddress(registry.address).slice(2).toLowerCase()}${chainIdHex}${byte(chainIdHex.length / 2)}${codeHex}${byte(code.length)}01${ERC8021_MARKER.slice(2)}` as Hex;
}

/** One ERC-8021 suffix parsed backwards from its marker. */
export interface ParsedSuffix {
  /** Byte offset where the suffix starts and where it ends (exclusive, after the marker). */
  start: number;
  end: number;
  schema: number;
  codes: string[];
  /** Schema 1 only. */
  registry?: { address: Address; chainId: number };
}

function indexOfMarker(data: Uint8Array, from: number): number {
  outer: for (let i = from; i + MARKER.length <= data.length; i++) {
    for (let j = 0; j < MARKER.length; j++) if (data[i + j] !== MARKER[j]) continue outer;
    return i;
  }
  return -1;
}

const ascii = (bytes: Uint8Array) => String.fromCharCode(...bytes);

/**
 * The suffix whose marker is the first one at or after `from`, parsed backwards, or null when there is no marker or
 * the bytes before it don't form a suffix that stays at or after `from`. `{ schema, start: -1 }` = unknown schema.
 */
export function parseSuffixFrom(data: Uint8Array, from: number): ParsedSuffix | null {
  const m = indexOfMarker(data, from);
  if (m < 0 || m - 2 < from) return null;
  const end = m + MARKER.length;
  const schema = data[m - 1]!;
  if (schema !== 0 && schema !== 1) return { start: -1, end, schema, codes: [] };
  const codesLength = data[m - 2]!;
  const codesStart = m - 2 - codesLength;
  if (codesStart < from) return null;
  const codesText = ascii(data.subarray(codesStart, m - 2));
  const codes = codesText.length > 0 ? codesText.split(",") : [];
  if (schema === 0) return { start: codesStart, end, schema, codes };
  if (codesStart - 1 < from) return null;
  const chainIdLength = data[codesStart - 1]!;
  const addressStart = codesStart - 1 - chainIdLength - 20;
  if (chainIdLength === 0 || addressStart < from) return null;
  // A chain id over 6 bytes isn't a safe integer and is no chain of ours: kept as -1 so the next suffix is still read.
  let chainId = chainIdLength > 6 ? -1 : 0;
  if (chainId === 0) for (const b of data.subarray(codesStart - 1 - chainIdLength, codesStart - 1)) chainId = chainId * 256 + b;
  const address = getAddress(bytesToHex(data.subarray(addressStart, addressStart + 20)));
  return { start: addressStart, end, schema, codes, registry: { address, chainId } };
}

function isOurs(s: ParsedSuffix, registry: PartnerRegistry): string | null {
  if (s.schema !== 1 || !s.registry || s.codes.length !== 1) return null;
  if (s.registry.chainId !== registry.chainId) return null;
  if (s.registry.address.toLowerCase() !== registry.address.toLowerCase()) return null;
  return isPartnerCodeFormat(s.codes[0]!) ? s.codes[0]! : null;
}

/**
 * Our partner code in the suffixes that start exactly at `start` (the end of a paying call's canonical encoding),
 * following at most 3 suffixes in a row; null when there is none.
 */
export function partnerCodeAt(data: Uint8Array, start: number, registry: PartnerRegistry): string | null {
  let pos = start;
  for (let k = 0; k < MAX_SUFFIXES; k++) {
    const s = parseSuffixFrom(data, pos);
    if (!s || s.start !== pos) return null; // also ends on an unknown schema (start -1)
    const code = isOurs(s, registry);
    if (code !== null) return code;
    pos = s.end;
  }
  return null;
}
