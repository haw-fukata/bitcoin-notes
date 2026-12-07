// Local regtest only. Uses Boltz's official transaction/script library.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { Address, OutScript, Script } from '@scure/btc-signer';
import { Musig, Networks, OutputType, Scripts, TaprootUtils, SwapTreeSerializer,
  reverseSwapTree, constructClaimTransaction, constructRefundTransaction } from 'boltz-core';

const base = 'http://127.0.0.1:19001/v2';
const hex = x => Buffer.from(x).toString('hex');
const bytes = x => Buffer.from(x, 'hex');
const pause = ms => new Promise(r => setTimeout(r, ms));
const evidence = { network: 'regtest', checkedOn: new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Tokyo'}).format(new Date()), tests: {} };
function cli(fn, ...args) {
  assert(/^(bitcoin-cli-sim-(client|server)|lncli-sim-client)$/.test(fn));
  const raw = execFileSync('docker', ['exec', 'boltz-scripts', 'bash', '-lc',
    `source /etc/profile.d/utils.sh; ${fn} "$@"`, '--', ...args.map(String)], {encoding:'utf8'}).trim();
  try { return JSON.parse(raw); } catch { return raw; }
}
const btc = (...args) => cli('bitcoin-cli-sim-client', ...args);
const mine = n => btc('-generate', n);
async function api(path, body) {
  const r = await fetch(base + path, body === undefined ? {} : {
    method: 'POST', headers: {'content-type':'application/json'}, body:JSON.stringify(body)});
  const result = await r.json();
  if (!r.ok) throw new Error(`${path}: ${JSON.stringify(result)}`);
  return result;
}
async function until(fn, label, timeout=120000) {
  const start=Date.now();
  while(Date.now()-start<timeout) { const result=await fn(); if(result) return result; await pause(1000); }
  throw new Error(`timeout: ${label}`);
}
function check(tx) { return btc('testmempoolaccept', JSON.stringify([tx.hex]))[0]; }
function addressFor(script) { return Address(Networks.regtest).encode(OutScript.decode(script)); }
function outputFor(address) { return OutScript.encode(Address(Networks.regtest).decode(address)); }
function claim(utxo, dest, preimage=utxo.preimage) {
  return constructClaimTransaction([{...utxo,preimage}],dest,1000n);
}
function makeUtxo(decoded, script, extra) {
  const out=decoded.vout.find(o=>o.scriptPubKey.hex===hex(script));
  assert(out, 'expected lockup output');
  return {transactionId:decoded.txid, vout:out.n, amount:BigInt(Math.round(out.value*1e8)),
    script, type:OutputType.Taproot, ...extra};
}
function summarize(result) {
  return {allowed:result.allowed, reason:result['reject-reason'] ?? null};
}
function save() { writeFileSync(new URL('./results.json', import.meta.url), JSON.stringify(evidence,null,2)+'\n'); }

assert.equal(btc('getblockchaininfo').chain,'regtest');
evidence.bitcoin=btc('getnetworkinfo').subversion;
evidence.lnd=cli('lncli-sim-client','getinfo').version;
evidence.boltz=await (await fetch('http://127.0.0.1:19001/version')).json();
const destination=outputFor(btc('getnewaddress','','bech32m'));
const secret=randomBytes(32), privateKey=secp256k1.utils.randomSecretKey();
const pubkey=secp256k1.getPublicKey(privateKey), paymentHash=sha256(secret);
const swap=await api('/swap/reverse',{from:'BTC',to:'BTC',invoiceAmount:100000,
  claimPublicKey:hex(pubkey),preimageHash:hex(paymentHash)});
const decodedInvoice=cli('lncli-sim-client','decodepayreq',swap.invoice);
assert.equal(decodedInvoice.payment_hash,hex(paymentHash));
assert.equal(Number(decodedInvoice.num_satoshis),100000);
const tree=SwapTreeSerializer.deserializeSwapTree(swap.swapTree);
const expected=reverseSwapTree(false,paymentHash,pubkey,bytes(swap.refundPublicKey),swap.timeoutBlockHeight);
assert.equal(hex(tree.claimLeaf.output),hex(expected.claimLeaf.output));
assert.equal(hex(tree.refundLeaf.output),hex(expected.refundLeaf.output));
const musig=Musig.create(privateKey,[bytes(swap.refundPublicKey),pubkey]);
const tweaked=TaprootUtils.tweakMusig(musig,tree.tree);
const script=Scripts.p2trOutput(tweaked.aggPubkey);
assert.equal(addressFor(script),swap.lockupAddress);
console.log('Verified invoice, script leaves, and Taproot lockup address');
let paymentOutput='';
const payment=spawn('docker',['exec','boltz-scripts','bash','-lc',
  'source /etc/profile.d/utils.sh; lncli-sim-client payinvoice --force --json "$1"','--',swap.invoice],{stdio:['ignore','pipe','pipe']});
payment.stdout.on('data',d=>{paymentOutput+=d;});
payment.stderr.on('data',d=>{paymentOutput+=d;});
let payExit; payment.on('exit',c=>{payExit=c;});
const status=await until(async()=>{
 const s=await api(`/swap/${swap.id}`);
 if(s.status==='transaction.mempool'||s.status==='transaction.confirmed') return s;
 if(payExit!==undefined) throw new Error(`payment exited (${payExit}): ${paymentOutput}`);
 return false;
},'Boltz lockup');
const payments=cli('lncli-sim-client','listpayments','--include_incomplete');
const pending=payments.payments.find(p=>p.payment_hash===hex(paymentHash));
assert.equal(pending.status,'IN_FLIGHT');
const lock=await api(`/swap/reverse/${swap.id}/transaction`);
const decoded=btc('decoderawtransaction',lock.hex);
const utxo=makeUtxo(decoded,script,{privateKey,preimage:secret,swapTree:tree,internalKey:musig.aggPubkey});
mine(1);
const wrong=check(claim(utxo,destination,randomBytes(32)));
assert.equal(wrong.allowed,false); assert.match(wrong['reject-reason'],/EQUALVERIFY/);
const short=check(claim(utxo,destination,secret.subarray(0,31)));
assert.equal(short.allowed,false); assert.match(short['reject-reason'],/EQUALVERIFY/);
const wrongSigner=check(claim({...utxo,privateKey:secp256k1.utils.randomSecretKey()},destination));
assert.equal(wrongSigner.allowed,false);
const tx=claim(utxo,destination), valid=check(tx); assert.equal(valid.allowed,true);
const claimTxid=btc('sendrawtransaction',tx.hex); mine(1);
await until(()=>payExit!==undefined,'Lightning payment completes');
assert.equal(payExit,0);
const completed=cli('lncli-sim-client','listpayments','--include_incomplete').payments.find(p=>p.payment_hash===hex(paymentHash));
assert.equal(completed.status,'SUCCEEDED');
assert.equal(completed.payment_preimage,hex(secret));
const final=await until(async()=>{const s=await api(`/swap/${swap.id}`);return s.status==='invoice.settled'&&s;},'Boltz invoice settled');
const claimDecoded=btc('getrawtransaction',claimTxid,true);
assert.deepEqual(claimDecoded.vin[0].txinwitness.map(h=>h.length/2),[64,32,61,65]);
assert.equal(claimDecoded.vin[0].txinwitness[1],hex(secret));
evidence.tests.reverseSwap={id:swap.id,invoiceSat:100000,lockupSat:Number(utxo.amount),
 paymentHash:hex(paymentHash),statusBefore:status.status,paymentBefore:pending.status,
 wrongPreimage:summarize(wrong),shortPreimage:summarize(short),wrongSigner:summarize(wrongSigner),
 validClaim:summarize(valid),claimTxid,lockupTxid:decoded.txid,
 witnessItemBytes:claimDecoded.vin[0].txinwitness.map(h=>h.length/2),
 claimScriptAsm:btc('decodescript',hex(tree.claimLeaf.output)).asm,
 refundScriptAsm:btc('decodescript',hex(tree.refundLeaf.output)).asm,
 paymentAfter:completed.status,statusAfter:final.status,confirmations:claimDecoded.confirmations};
save();
console.log('Reverse swap: IN_FLIGHT -> script-path claim -> SUCCEEDED / invoice.settled');

// Separate fixture: the refund key belongs to this test, not to the Boltz server.
// This checks the exact script template on Bitcoin Core, not server refund automation.
const claimKey=secp256k1.utils.randomSecretKey(), refundKey=secp256k1.utils.randomSecretKey();
const fixtureSecret=randomBytes(32), height=btc('getblockcount'), expiry=height+4;
const fixtureTree=reverseSwapTree(false,sha256(fixtureSecret),secp256k1.getPublicKey(claimKey),secp256k1.getPublicKey(refundKey),expiry);
const agg=Musig.create(claimKey,[secp256k1.getPublicKey(refundKey),secp256k1.getPublicKey(claimKey)]);
const fixtureScript=Scripts.p2trOutput(TaprootUtils.tweakMusig(agg,fixtureTree.tree).aggPubkey);
const fixtureTxid=btc('sendtoaddress',addressFor(fixtureScript),0.001);
mine(1);
const fixture=makeUtxo(btc('getrawtransaction',fixtureTxid,true),fixtureScript,
 {privateKey:refundKey,swapTree:fixtureTree,internalKey:agg.aggPubkey});
const refund=constructRefundTransaction([fixture],destination,expiry,1000n);
const before=check(refund); assert.equal(before.allowed,false);assert.match(before['reject-reason'],/non-final/);
// nLockTime is a lower bound; tip >= expiry allows inclusion in the next block.
mine(expiry-btc('getblockcount'));
const after=check(refund);assert.equal(after.allowed,true);
const claimAfter=check(claim({...fixture,privateKey:claimKey,preimage:fixtureSecret},destination));
assert.equal(claimAfter.allowed,true);
const refundTxid=btc('sendrawtransaction',refund.hex);mine(1);
evidence.tests.refundFixture={scope:'local UTXO using official reverseSwapTree; not a Boltz API swap',
 expiry,before:summarize(before),after:summarize(after),claimAlsoValidAfterExpiry:summarize(claimAfter),
 refundTxid,confirmations:btc('getrawtransaction',refundTxid,true).confirmations};
const shaLeaf=Script.encode(['SIZE',32,'EQUALVERIFY','SHA256',sha256(fixtureSecret),'EQUALVERIFY',secp256k1.getPublicKey(claimKey).subarray(1),'CHECKSIG']);
assert.equal(fixtureTree.claimLeaf.output.length,61);assert.equal(shaLeaf.length,73);
assert.equal(hex(ripemd160(paymentHash)),hex(ripemd160(sha256(secret))));
evidence.tests.scriptSize={hash160Bytes:fixtureTree.claimLeaf.output.length,sha256Bytes:shaLeaf.length,savedBytes:12};
save();console.log('Refund fixture: premature rejected; mature accepted; claim remains valid after expiry');
console.log(JSON.stringify(evidence,null,2));
