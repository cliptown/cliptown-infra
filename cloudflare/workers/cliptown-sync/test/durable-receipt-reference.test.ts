// Reference only: ephemeral keys, synthetic identities; no provider or eviction.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';

const names = ['key_id','epoch','owner','clip','seq','digest','bytes','archive','until'];
const domain = 'cliptown.durable-archive-claim.v1';
function bytes(c) {
  if (Object.keys(c).sort().join(',') !== [...names].sort().join(',')) throw Error('claim shape');
  if (!['key_id','epoch','clip','archive'].every(k => typeof c[k] === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(c[k]))) throw Error('identity');
  if (!['owner','digest'].every(k => typeof c[k] === 'string' && /^[0-9a-f]{64}$/.test(c[k]))) throw Error('digest');
  if (!['seq','bytes','until'].every(k => Number.isSafeInteger(c[k]) && c[k] > 0)) throw Error('integer');
  return Buffer.from(JSON.stringify([domain,...names.map(k => c[k])]), 'utf8');
}
function matches(c, signature, expected, trust, now) {
  try {
    if (c.key_id !== trust.key_id || c.epoch !== trust.epoch || c.until <= now) return false;
    if (!['owner','clip','seq','digest','bytes','archive'].every(k => c[k] === expected[k])) return false;
    return verify(null, bytes(c), trust.publicKey, signature);
  } catch { return false; }
}
const sample = Object.freeze({key_id:'test-key',epoch:'test-epoch',owner:'a'.repeat(64),clip:'test-clip',seq:9,digest:'b'.repeat(64),bytes:42,archive:'test-archive',until:1000});

test('canonical signed claim rejects every field mutation and wrong trust root', () => {
  const pair = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519');
  const trust = {key_id:sample.key_id,epoch:sample.epoch,publicKey:pair.publicKey};
  const signature = sign(null, bytes(sample), pair.privateKey);
  assert.ok(matches(sample, signature, sample, trust, 999));
  assert.deepEqual(bytes({...sample}), bytes(Object.fromEntries(Object.entries(sample).reverse())));
  for (const name of names) {
    const value = typeof sample[name] === 'number' ? sample[name]+1 : name === 'owner' || name === 'digest' ? 'c'.repeat(64) : sample[name]+'-changed';
    assert.equal(matches({...sample,[name]:value}, signature, sample, trust, 999), false, name);
    assert.equal(verify(null, bytes({...sample,[name]:value}), pair.publicKey, signature), false, name);
  }
  assert.equal(matches(sample,signature,sample,{...trust,publicKey:other.publicKey},999),false);
  assert.equal(matches(sample,signature,sample,{...trust,epoch:'rotated'},999),false);
  assert.equal(matches(sample,signature,sample,trust,1000),false);
  assert.equal(matches(sample,signature,{...sample,seq:10},trust,999),false);
  assert.equal(matches({...sample,unexpected:true},signature,sample,trust,999),false);
  assert.equal(matches({...sample,seq:Number.MAX_SAFE_INTEGER+1},signature,sample,trust,999),false);
});

test('observation and valid signature alone cannot authorize eviction', () => {
  // Abstract policy only; the current deployment has no durable hold or issuer.
  const eligible = x => x.signature && x.binding && x.hold && x.restore && x.lock && !x.pin && !x.pending && x.generation;
  let accepted = 0;
  for (let mask=0;mask<256;mask++) {
    const [signature,binding,hold,restore,lock,pin,pending,generation] = Array.from({length:8},(_,i)=>!!(mask&(1<<i)));
    const x={signature,binding,hold,restore,lock,pin,pending,generation};
    assert.equal(eligible(x),mask===159);
    if(eligible(x)) accepted++;
    assert.equal(eligible({...x,hold:false}),false);
  }
  assert.equal(accepted,1);
});
