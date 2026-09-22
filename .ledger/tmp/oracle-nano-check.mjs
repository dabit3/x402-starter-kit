// Oracle check for the NanoProvider laws. Reads the BUILT module and asserts
// concrete behaviors across math, requirement shape, AND the verification path
// (with an injected mock fetch), so mutations anywhere in the file fail it.
import { xnoToRaw, rawToXno, NanoProvider, NANO_RAW_PER_XNO } from '../../dist/NanoProvider.js';

const failures = [];
const ADDR = 'nano_3af3n8it5af3n8it5af3n8it5af3n8it5af3n8it5af3n8it5af3qc7i5mny';

function check(label, ok) {
  if (!ok) failures.push(label);
}
function ok(cond) { return cond === true; }

// --- L0: amount math in raw XNO (30 decimals) ---
check('L0: 0.1 XNO raw', xnoToRaw(0.1) === '100000000000000000000000000000');
check('L0: 0.001 XNO raw', xnoToRaw(0.001) === '1000000000000000000000000000');
check('L0: 1 XNO raw', xnoToRaw(1) === '1000000000000000000000000000000');
check('L0: constant = 1e30', NANO_RAW_PER_XNO === 1000000000000000000000000000000);
check('L0: roundtrip 0.001', rawToXno('1000000000000000000000000000') === 0.001);

// Negative amounts must throw (this catches the xno < 0 -> xno >= 0 mutant).
let threwNeg = false;
try { xnoToRaw(-0.5); } catch { threwNeg = true; }
check('L0: negative throws', threwNeg);

// --- L1: requirement shape ---
const p = new NanoProvider({ payToAddress: ADDR, network: 'nano:mainnet', price: 0.1, fetchFn: async () => new Response('{}') });
const req = p.buildRequirements();
check('L1: network nano:mainnet', req.network === 'nano:mainnet');
check('L1: asset XNO', req.asset === 'XNO');
check('L1: scheme exact', req.scheme === 'exact');
check('L1: payTo nano_', req.payTo === ADDR);
check('L1: amount 0.1', req.amount === '100000000000000000000000000000');

// --- L2-equivalent: verification path with an injected mock fetch ---
// A mock Nano RPC returning one receive block of exactly the required amount.
const mockRPC = async () => new Response(JSON.stringify({
  history: [{
    type: 'receive',
    account: ADDR,
    amount: '100000000000000000000000000000',
    hash: '0000000000000000000000000000000000000000000000000000000000000001',
    source: 'nano_1111111111111111111111111111111111111111111111111111hifc8npp',
  }],
}));
const p2 = new NanoProvider({ payToAddress: ADDR, network: 'nano:mainnet', price: 0.1, fetchFn: mockRPC });
const confirm = await p2.confirmPayment('100000000000000000000000000000');
check('L2: confirm valid on matching block', confirm.isValid === true);
check('L2: confirm matched exact amount', confirm.blockHash === '0000000000000000000000000000000000000000000000000000000000000001');

// Wrong-amount block must NOT confirm.
const mockWrong = async () => new Response(JSON.stringify({
  history: [{ type: 'receive', account: ADDR, amount: '42', hash: 'abcd', source: 'nano_x' }],
}));
const p3 = new NanoProvider({ payToAddress: ADDR, network: 'nano:mainnet', price: 0.1, fetchFn: mockWrong });
const bad = await p3.confirmPayment('100000000000000000000000000000');
check('L2: wrong amount not valid', bad.isValid === false);

// Settle uses the same confirm; valid block -> success + transaction.
const settle = await p2.settle('100000000000000000000000000000');
check('L2: settle success on matching block', settle.success === true);
check('L2: settle block hash set', settle.transaction === '0000000000000000000000000000000000000000000000000000000000000001');

if (failures.length) {
  console.error('FAILED:');
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log('ORACLE PASS');
