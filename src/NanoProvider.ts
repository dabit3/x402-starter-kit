import type { PaymentPayload } from '@x402/core/types';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { blake2b, isValidNanoAddress, nanoAddressToPubkey } from './nanoAddress.js';

// Nano (XNO) is the fee-free, instant rail of the Nano network. Unlike EVM or
// Solana it has no gas, no token accounts and no facilitator role: a settlement
// is a single confirmed block that moves raw XNO from one account to another.
// That makes it the cheapest possible x402 settlement — nothing for the buyer
// to fund beyond the price itself, and nothing for the merchant to run to settle.

export interface NanoPaymentRequirement {
  scheme: 'exact';
  network: 'nano:mainnet' | 'nano:testnet';
  amount: string; // integer raw XNO, 30 decimals
  asset: 'XNO';
  payTo: string; // receive-only nano_... address (no private key needed)
  maxTimeoutSeconds: number;
  extra: {
    name: 'Nano';
    version: '2';
    work: 'required';
    // Present on an issued offer: the order this payment must be bound to.
    orderId?: string;
    // Hex of the 32-byte commitment the send block must carry as its
    // representative (encode it as a nano_ account). See NanoProvider.
    representativePubkey?: string;
  };
}

export interface NanoOrder {
  orderId: string;
  payTo: string;
  amountRaw: string;
  expiresAt: number; // ms since epoch
  status: 'pending' | 'paid';
  blockHash?: string;
  payer?: string;
}

/**
 * Persistent order + block-claim store. Injectable so a deployment can back it
 * with its own database; the default is a JSON file that survives a restart.
 * claimBlock must be atomic: it returns false when the hash is already claimed
 * (a block hash maps to exactly one order).
 */
export interface NanoOrderStore {
  putOrder(order: NanoOrder): void;
  getOrder(orderId: string): NanoOrder | undefined;
  claimBlock(blockHash: string, orderId: string, expiresAt: number): boolean;
}

/** File-backed store (synchronous read-modify-write: atomic within a process). */
export class FileNanoOrderStore implements NanoOrderStore {
  constructor(private readonly path: string = process.env.NANO_STATE_FILE || '.nano-state.json') {}

  private load(): { orders: Record<string, NanoOrder>; claims: Record<string, { orderId: string; expiresAt: number }> } {
    if (!existsSync(this.path)) return { orders: {}, claims: {} };
    return JSON.parse(readFileSync(this.path, 'utf8'));
  }
  private save(state: object) {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
  putOrder(order: NanoOrder) {
    const s = this.load();
    s.orders[order.orderId] = order;
    this.save(s);
  }
  getOrder(orderId: string) {
    return this.load().orders[orderId];
  }
  claimBlock(blockHash: string, orderId: string, expiresAt: number) {
    const s = this.load();
    const prior = s.claims[blockHash];
    if (prior && prior.orderId !== orderId) return false;
    s.claims[blockHash] = { orderId, expiresAt };
    this.save(s);
    return true;
  }
}

/** In-memory store for tests. */
export class MemoryNanoOrderStore implements NanoOrderStore {
  private orders = new Map<string, NanoOrder>();
  private claims = new Map<string, string>();
  putOrder(order: NanoOrder) {
    this.orders.set(order.orderId, { ...order });
  }
  getOrder(orderId: string) {
    const o = this.orders.get(orderId);
    return o && { ...o };
  }
  claimBlock(blockHash: string, orderId: string, _expiresAt?: number) {
    const prior = this.claims.get(blockHash);
    if (prior && prior !== orderId) return false;
    this.claims.set(blockHash, orderId);
    return true;
  }
}

export const NANO_RPC_TIMEOUT_MS = 10_000;
export const NANO_RPC_MAX_BYTES = 64 * 1024;

/** https, or plain http only to a loopback host. */
export function assertSafeRpcUrl(rpcUrl: string): void {
  let u: URL;
  try {
    u = new URL(rpcUrl);
  } catch {
    throw new Error(`Invalid Nano RPC URL: ${rpcUrl}`);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && loopback))) {
    throw new Error('Nano RPC URL must be https (plain http is only allowed for loopback)');
  }
}

/** SHA-256("xno-binding/v1/rep|" + orderId + "|" + payTo + "|" + amountRaw). */
export function orderCommitment(orderId: string, payTo: string, amountRaw: string): Buffer {
  return createHash('sha256')
    .update(`xno-binding/v1/rep|${orderId}|${payTo}|${amountRaw}`)
    .digest();
}

export interface NanoVerifyResult {
  isValid: boolean;
  payer?: string;
  blockHash?: string;
  invalidReason?: string;
}

export interface NanoSettleResult {
  success: boolean;
  transaction?: string;
  network: string;
  payer?: string;
  errorReason?: string;
}

export const NANO_RAW_PER_XNO = 1_000_000_000_000_000_000_000_000_000_000; // 1 XNO = 1e30 raw

const DEFAULT_MAX_TIMEOUT_SECONDS = 600;

// Both Nano networks use the same address alphabet but different network
// prefix; this maps a CAIP-2-like network value to a Nano RPC node.
const NANO_NETWORKS = ['nano:mainnet', 'nano:testnet'] as const;
export type NanoNetwork = (typeof NANO_NETWORKS)[number];

/**
 * Convert a decimal XNO amount (e.g. 0.001) into integer raw units (1e27).
 * Accepts a number or decimal string to avoid exponent-notation issues with
 * very small values. Parses whole and fractional digits directly, with at
 * most 30 fractional digits. Rejects values that cannot be represented
 * exactly in raw units.
 */
export function xnoToRaw(xno: number | string): string {
  const str = typeof xno === 'number' ? String(xno) : xno;

  // Expand scientific notation: "1e-7" -> "0.0000001"
  const expMatch = str.match(/^(-?\d+(?:\.\d+)?)[eE]\s*([+-]?\d+)$/);
  if (expMatch) {
    const [_, mantissa, exponent] = expMatch;
    const exp = parseInt(exponent, 10);
    const [whole = '0', frac = ''] = mantissa.split('.');
    const digits = whole.replace('-', '') + frac;
    const pointPos = (whole.startsWith('-') ? whole.length - 1 : whole.length);
    const targetPos = pointPos + exp;
    let expanded: string;
    if (targetPos <= 0) {
      expanded = '0.' + '0'.repeat(-targetPos) + digits;
    } else if (targetPos >= digits.length) {
      expanded = digits + '0'.repeat(targetPos - digits.length);
    } else {
      expanded = digits.slice(0, targetPos) + '.' + digits.slice(targetPos);
    }
    // Recurse with the expanded form
    return xnoToRaw(expanded);
  }

  if (str === '0' || str === '0.0') return '0';

  // Reject non-numeric
  if (!/^-?\d+(?:\.\d+)?$/.test(str.replace(/^0+(?=\d)/, ''))) {
    throw new Error(`Invalid Nano amount: ${xno}`);
  }

  const negative = str.startsWith('-');
  const absStr = negative ? str.slice(1) : str;

  let [whole = '0', frac = ''] = absStr.split('.');

  // Validate fraction length (max 30 decimal places)
  if (frac.length > 30) {
    throw new Error(
      `Nano amount has ${frac.length} decimal places; maximum is 30: ${xno}`
    );
  }

  // Strip leading zeros from whole part
  whole = whole.replace(/^0+(?=\d)/, '') || '0';

  // Pad fraction to 30 digits
  const scaled = whole + frac.padEnd(30, '0');
  const result = scaled.replace(/^0+(?=\d)/, '') || '0';

  if (negative) {
    throw new Error(`Negative Nano amount: ${xno}`);
  }

  return result;
}

/**
 * Convert integer raw XNO back to a decimal XNO value, for display/logging.
 */
export function rawToXno(raw: string | bigint): number {
  return Number(raw) / NANO_RAW_PER_XNO;
}

function isNanoPayTo(address: string): boolean {
  return isValidNanoAddress(address);
}

export interface NanoProviderOptions {
  payToAddress: string;
  network: string; // 'nano:mainnet' | 'nano:testnet' | 'nano' (= nano:mainnet)
  price: number | string; // in XNO (string avoids exponent-notation loss)
  rpcUrl?: string; // default rainstorm.city/api (mainnet); required for nano:testnet
  fetchFn?: typeof fetch; // injectable for testing
  store?: NanoOrderStore; // persistent orders + claimed block hashes
  confirmPolls?: number; // block_info reads while waiting for a published block (default 20)
  confirmPollMs?: number; // pause between them (default 500 ms)
}

/**
 * Merchant-side provider for settling x402 payments in Nano (XNO).
 *
 * Cost model: the buyer sends raw XNO to a receive-only nano_ address; the
 * block confirming that transfer is the settlement, so verify and settle are
 * the same check with no facilitator and no second on-chain step.
 *
 * IMPORTANT — verification accepts a submitted block hash from the buyer
 * and confirms it via block_info. It does NOT read the merchant's
 * account_history (which will be empty for a receive-only address).
 *
 * Binding: every 402 issues an order with a random 128-bit id. The buyer signs
 * the send block with the order commitment (see orderCommitment) as its
 * representative, so the block itself names the order, the destination and
 * the price; a block hash alone, or a block meant for another order, is
 * refused. A claimed block hash is recorded one-to-one with its order in the
 * (persistent) store before the payment counts. This is option C of
 * dhyabi2/xno-call-binding (docs/BINDING-STANDARD.md).
 */
export class NanoProvider {
  private readonly payTo: string;
  private readonly network: NanoNetwork;
  private readonly priceRaw: string;
  private readonly rpcUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly store: NanoOrderStore;
  private readonly orderTtlMs: number;
  private readonly confirmPolls: number;
  private readonly confirmPollMs: number;

  constructor(options: NanoProviderOptions) {
    if (!isNanoPayTo(options.payToAddress)) {
      throw new Error(
        `payToAddress must be a valid nano_ (or xrb_) address, got: ${options.payToAddress}`
      );
    }
    this.payTo = options.payToAddress;
    // Accept the bare "nano" shorthand as mainnet, and reject unknown values.
    const normalized =
      options.network === 'nano'
        ? 'nano:mainnet'
        : options.network;
    if (!NANO_NETWORKS.includes(normalized as NanoNetwork)) {
      throw new Error(
        `Unknown Nano network "${options.network}". Use "nano:mainnet" (or "nano") or "nano:testnet".`
      );
    }
    this.network = normalized as NanoNetwork;
    // A Nano block carries no network id: the node decides which ledger is
    // read. The default node is a mainnet node, so a test network must name
    // its own, or a nano:testnet payment would be checked against mainnet.
    if (this.network !== 'nano:mainnet' && !options.rpcUrl) {
      throw new Error(`rpcUrl is required for ${this.network} (the default node is a mainnet node)`);
    }
    this.priceRaw = xnoToRaw(options.price);
    this.rpcUrl = options.rpcUrl || 'https://rainstorm.city/api';
    assertSafeRpcUrl(this.rpcUrl);
    this.fetchFn = options.fetchFn || fetch;
    this.store = options.store || new FileNanoOrderStore();
    this.orderTtlMs = DEFAULT_MAX_TIMEOUT_SECONDS * 1000;
    this.confirmPolls = Math.max(1, options.confirmPolls ?? 20);
    this.confirmPollMs = options.confirmPollMs ?? 500;
  }

  /** Build the x402 v2 payment requirement for Nano. */
  buildRequirements(order?: NanoOrder): NanoPaymentRequirement {
    return {
      scheme: 'exact',
      network: this.network,
      amount: this.priceRaw,
      asset: 'XNO',
      payTo: this.payTo,
      maxTimeoutSeconds: DEFAULT_MAX_TIMEOUT_SECONDS,
      extra: {
        name: 'Nano',
        version: '2',
        work: 'required',
        ...(order
          ? {
              orderId: order.orderId,
              representativePubkey: orderCommitment(order.orderId, order.payTo, order.amountRaw).toString('hex'),
            }
          : {}),
      },
    };
  }

  /** Issue a new order (random opaque id) and persist it. */
  createOrder(): NanoOrder {
    const order: NanoOrder = {
      orderId: randomBytes(16).toString('hex'),
      payTo: this.payTo,
      amountRaw: this.priceRaw,
      expiresAt: Date.now() + this.orderTtlMs,
      status: 'pending',
    };
    this.store.putOrder(order);
    return order;
  }

  /** The HTTP 402 response body shape the server returns while unpaid. */
  createPaymentRequiredResponse() {
    return {
      x402Version: 2,
      accepts: [this.buildRequirements(this.createOrder())],
      error: 'Payment required for service: /process-request',
      resource: {
        description: 'AI request processing service',
        mimeType: 'application/json',
      },
    };
  }

  private async rpc(action: 'account_history' | 'account_info' | 'block_info' | 'process', body: object): Promise<any> {
    const response = await this.fetchFn(this.rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...body }),
      signal: AbortSignal.timeout(NANO_RPC_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Nano RPC ${action} failed (${response.status})`);
    }
    const declared = Number(response.headers?.get?.('content-length') || 0);
    if (declared > NANO_RPC_MAX_BYTES) throw new Error('Nano RPC response too large');
    const text = await response.text();
    if (text.length > NANO_RPC_MAX_BYTES) throw new Error('Nano RPC response too large');
    return JSON.parse(text);
  }

  /**
   * Verify a Nano payment by confirming the buyer-submitted send-block hash
   * via block_info. Does NOT depend on the merchant having a receive block
   * (a receive-only merchant never publishes one — the send block on Nano's
   * ledger is the settlement and the receipt).
   *
   * @param submittedBlockHash - The block hash the buyer claims paid this order.
   * @param orderId - The order issued with the 402 (its claim secret).
   */
  async confirmPayment(
    submittedBlockHash: string,
    orderId: string
  ): Promise<NanoVerifyResult> {
    const fail = (invalidReason: string): NanoVerifyResult => ({ isValid: false, invalidReason });

    if (typeof submittedBlockHash !== 'string' || !/^[0-9A-Fa-f]{64}$/.test(submittedBlockHash)) {
      return fail('Invalid block hash format — must be a 64-char hex string');
    }
    const hash = submittedBlockHash.toUpperCase();

    const order = typeof orderId === 'string' ? this.store.getOrder(orderId) : undefined;
    if (!order) return fail('Unknown order — request a new 402 offer');
    if (order.status === 'paid') return fail('Order already has a confirmed payment');
    if (Date.now() > order.expiresAt) return fail('Order expired — request a new 402 offer');

    try {
      const blockData = await this.rpc('block_info', { hash, json_block: 'true' });

      // block_info must return a confirmed block
      if (!blockData || blockData.error) {
        return fail(blockData?.error || 'Block not found on the Nano network');
      }
      if (!blockData.confirmed || String(blockData.confirmed) !== 'true') {
        return fail('Block is not confirmed on the Nano network');
      }
      if (blockData.subtype !== 'send') {
        return fail(`Block is a ${blockData.subtype} block; expected send`);
      }

      const contents = blockData.contents || {};
      // The destination is the nano_ address in link_as_account.
      const dest = contents.link_as_account ?? blockData.link_as_account;
      if (!dest || dest !== order.payTo) {
        return fail('Send block destination does not match merchant address');
      }
      // The amount must match this order exactly.
      if (blockData.amount !== order.amountRaw) {
        return fail(`Send block amount ${blockData.amount} does not match required ${order.amountRaw}`);
      }
      // The block must carry this order's commitment as its representative.
      const rep = nanoAddressToPubkey(contents.representative);
      const want = orderCommitment(order.orderId, order.payTo, order.amountRaw);
      if (!rep || Buffer.compare(Buffer.from(rep), want) !== 0) {
        return fail('Block is not bound to this order (representative commitment mismatch)');
      }

      // One block, one order: claim the hash (persistently) before counting it.
      if (!this.store.claimBlock(hash, order.orderId, order.expiresAt)) {
        return fail('Payment block hash already used for a different order');
      }
      const payer = blockData.block_account ?? blockData.account ?? contents.account;
      this.store.putOrder({ ...order, status: 'paid', blockHash: hash, payer });

      return { isValid: true, payer, blockHash: hash };
    } catch (error) {
      return fail(error instanceof Error ? error.message : 'Nano RPC error');
    }
  }

  /**
   * Verify and publish a signed send block that the buyer has NOT published
   * (`payload.block`, as in the x402nano exact scheme,
   * https://github.com/x402nano/schemes/blob/main/exact.md). The block is
   * checked against the order and the payer's confirmed account state, then
   * published with `process` and counted only once the network confirms it,
   * so nothing is served before the money has moved. The node checks the
   * signature and the work when it processes the block.
   *
   * A block that is already on the ledger is refused: its contents are public,
   * so anyone could present it. That is also why this path needs no
   * representative commitment; the hash path keeps it.
   *
   * @param block - The signed state block (JSON fields as the node uses them).
   * @param orderId - The order issued with the 402.
   */
  async confirmSignedBlock(block: unknown, orderId: string): Promise<NanoVerifyResult> {
    const fail = (invalidReason: string): NanoVerifyResult => ({ isValid: false, invalidReason });

    const parsed = parseSendBlock(block);
    if (typeof parsed === 'string') return fail(parsed);
    const { hash } = parsed;

    const order = typeof orderId === 'string' ? this.store.getOrder(orderId) : undefined;
    if (!order) return fail('Unknown order — request a new 402 offer');
    if (order.status === 'paid') return fail('Order already has a confirmed payment');
    if (Date.now() > order.expiresAt) return fail('Order expired — request a new 402 offer');
    const payToKey = nanoAddressToPubkey(order.payTo);
    if (!payToKey || Buffer.compare(Buffer.from(payToKey), parsed.link) !== 0) {
      return fail('Send block link does not match merchant address');
    }
    // One block in flight per order. Only the block this order already
    // published may be presented again (to wait for its confirmation).
    const retry = order.blockHash === hash;
    if (order.blockHash && !retry) return fail('Order already has a payment in flight');

    try {
      if (!retry) {
        // A block already on the ledger is public: refuse it before any claim.
        const known = await this.rpc('block_info', { hash, json_block: 'true' });
        if (!known || known.error !== 'Block not found') {
          if (known && !known.error) return fail('Block is already published; send the signed block unpublished');
          throw new Error(known?.error || 'block_info gave no answer');
        }
        const info = await this.rpc('account_info', {
          account: parsed.account,
          include_confirmed: 'true',
        });
        if (!info || info.error) return fail(`Payer account cannot be read: ${info?.error || 'no answer'}`);
        if (info.frontier !== parsed.previous || info.confirmed_frontier !== parsed.previous) {
          return fail('Block previous is not the payer account confirmed frontier');
        }
        const before = String(info.confirmed_balance ?? info.balance ?? '');
        if (!/^\d{1,40}$/.test(before) || BigInt(before) - BigInt(parsed.balance) !== BigInt(order.amountRaw)) {
          return fail(`Send block does not move exactly ${order.amountRaw} raw`);
        }
        if (!this.store.claimBlock(hash, order.orderId, order.expiresAt)) {
          return fail('Payment block hash already used for a different order');
        }
        // Recorded before publishing: a lost answer is resolved by a retry.
        this.store.putOrder({ ...order, blockHash: hash });
      }

      const seen = await this.rpc('block_info', { hash, json_block: 'true' });
      if (seen?.error === 'Block not found') {
        let published: any;
        try {
          published = await this.rpc('process', { json_block: 'true', subtype: 'send', block: parsed.json });
        } catch (error) {
          return fail(`Block may be published; send the same payment again (${error instanceof Error ? error.message : 'process failed'})`);
        }
        if (!published || published.hash !== hash) {
          // Refused by the node (signature, work, balance, fork...): this
          // block can never pay, and the order is free for another one.
          this.store.putOrder({ ...order, blockHash: undefined });
          return fail(`Node refused the block: ${published?.error || 'no hash returned'}`);
        }
      } else if (!seen || seen.error) {
        throw new Error(seen?.error || 'block_info gave no answer');
      }

      for (let i = 0; i < this.confirmPolls; i++) {
        const state = i === 0 && seen && !seen.error ? seen : await this.rpc('block_info', { hash, json_block: 'true' });
        if (state && String(state.confirmed) === 'true') {
          this.store.putOrder({ ...order, status: 'paid', blockHash: hash, payer: parsed.account });
          return { isValid: true, payer: parsed.account, blockHash: hash };
        }
        if (i + 1 < this.confirmPolls) await new Promise((r) => setTimeout(r, this.confirmPollMs));
      }
      return fail('Block published but not confirmed yet; send the same payment again shortly');
    } catch (error) {
      return fail(error instanceof Error ? error.message : 'Nano RPC error');
    }
  }

  /**
   * Settle by returning the verification already proven and recorded for this
   * order. For Nano, settlement is the confirmed send block itself — no
   * second on-chain step exists.
   */
  async settle(orderId: string): Promise<NanoSettleResult> {
    const order = typeof orderId === 'string' ? this.store.getOrder(orderId) : undefined;
    if (!order || order.status !== 'paid' || !order.blockHash) {
      return {
        success: false,
        network: this.network,
        errorReason: 'No verified payment found for this order',
      };
    }
    return {
      success: true,
      transaction: order.blockHash,
      network: this.network,
      payer: order.payer,
    };
  }
}

const HEX = (n: number) => new RegExp(`^[0-9A-Fa-f]{${n}}$`);

/** Hash of a state block (BLAKE2b-256 over the preamble and its fields). */
export function stateBlockHash(account: Uint8Array, previous: Uint8Array, representative: Uint8Array, balance: bigint, link: Uint8Array): string {
  const bytes = new Uint8Array(176);
  bytes[31] = 6; // state block preamble
  bytes.set(account, 32);
  bytes.set(previous, 64);
  bytes.set(representative, 96);
  for (let i = 0; i < 16; i++) bytes[143 - i] = Number((balance >> BigInt(8 * i)) & 0xffn);
  bytes.set(link, 144);
  return Buffer.from(blake2b(bytes, 32)).toString('hex').toUpperCase();
}

/** Read an x402nano `payload.block` send block, or say why it is not one. */
export function parseSendBlock(block: unknown):
  | { hash: string; account: string; previous: string; balance: string; link: Buffer; json: Record<string, string> }
  | string {
  if (!block || typeof block !== 'object') return 'payload.block is not an object';
  const b = block as Record<string, unknown>;
  const str = (k: string) => (typeof b[k] === 'string' ? (b[k] as string) : '');
  if (str('type') !== 'state') return 'payload.block is not a state block';
  const account = nanoAddressToPubkey(str('account'));
  const representative = nanoAddressToPubkey(str('representative'));
  if (!account || !representative) return 'payload.block has an invalid account or representative';
  if (!HEX(64).test(str('previous')) || /^0+$/.test(str('previous'))) return 'payload.block previous is not a block hash';
  if (!HEX(64).test(str('link'))) return 'payload.block link is not 64 hex characters';
  if (!/^\d{1,39}$/.test(str('balance'))) return 'payload.block balance is not a raw amount';
  if (!HEX(128).test(str('signature'))) return 'payload.block signature is not 128 hex characters';
  if (!HEX(16).test(str('work'))) return 'payload.block work is not 16 hex characters';
  const previous = str('previous').toUpperCase();
  const link = Buffer.from(str('link'), 'hex');
  const hash = stateBlockHash(account, Buffer.from(previous, 'hex'), representative, BigInt(str('balance')), link);
  return {
    hash,
    account: str('account'),
    previous,
    balance: str('balance'),
    link,
    // Only the fields the node needs; link_as_account is not covered by the hash.
    json: {
      type: 'state',
      account: str('account'),
      previous,
      representative: str('representative'),
      balance: str('balance'),
      link: str('link').toUpperCase(),
      signature: str('signature').toUpperCase(),
      work: str('work').toLowerCase(),
    },
  };
}

export type { PaymentPayload };
