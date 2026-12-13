// Bounded recovery reference; no live cloud, no actual restore or retention proof.
import test from 'node:test';
import assert from 'node:assert/strict';

function recoveryModel(mutant="correct") {
  // MODEL_ONLY. One synthetic clip; revisions 1/3/4 live, 2 tombstone.
  // Stage captures committed D1 state; worker crash loses only volatile queue.
  const live=r=>r>0&&r!==2;
  const initial=[0,0,0,0,false]; // D1, archive, queue mask, last observation, local removed
  const actions=["advance","stage","deliver1","deliver2","deliver3","deliver4","crash","observe","evict"];
  const key=s=>JSON.stringify(s);
  const step=(s,a)=>{
    let [d,n,q,o,removed]=s;
    if(a==="advance"){if(d===4)return null;d++;removed=false;}
    else if(a==="stage"){if(!d||(q&(1<<d)))return null;q|=1<<d;}
    else if(a.startsWith("deliver")){const r=Number(a.slice(7));if(!(q&(1<<r)))return null;q&=~(1<<r);
      if(mutant==="unfenced")n=r;else if(r>n)n=mutant==="physical-delete"&&r===2?0:r;
    }
    else if(a==="crash"){if(!q)return null;q=0;}
    else if(a==="observe"){if(d!==n||!live(d)||o===d)return null;o=d;}
    else if(a==="evict"){if(mutant!=="observations-authorize"||o!==d||!live(d)||removed)return null;removed=true;}
    return [d,n,q,o,removed];
  };
  const check=(s,t)=>{
    if(t[0]<s[0]||t[1]<s[1]||t[1]>t[0])throw Error("revision regressed");
    if(t[4])throw Error("local removed without durable hold");
  };
  const states=[initial],paths=[[]],seen=new Set([key(initial)]);let transitions=0,denied=0,recovered=0;
  for(let i=0;i<states.length;i++){
    const s=states[i];
    for(const a of actions){const t=step(s,a);if(!t){denied++;continue;}transitions++;
      try{check(s,t);}catch(e){return {witness:[...paths[i],a],reason:e.message};}
      if(!seen.has(key(t))){seen.add(key(t));states.push(t);paths.push([...paths[i],a]);}
    }
    if(mutant==="correct"){
      let t=step(s,"crash")??s;
      if(t[0]>0){t=step(t,"stage")??t;t=step(t,"deliver"+t[0])??t;}
      if(t[0]!==t[1]||t[4])throw Error("constructive recovery failed");recovered++;
    }
  }
  return {states:states.length,transitions,denied,recovered};
}

test('archive recovery after volatile crash and out-of-order delivery', () => {
  assert.deepEqual(recoveryModel(), {"states":283,"transitions":1055,"denied":1492,"recovered":283});
});

test('weakened revision and retirement guards produce counterexamples', () => {
  for (const [name,expected] of Object.entries({"unfenced":{"witness":["advance","stage","advance","stage","deliver2","deliver1"],"reason":"revision regressed"},"physical-delete":{"witness":["advance","stage","advance","stage","deliver1","deliver2"],"reason":"revision regressed"},"observations-authorize":{"witness":["advance","stage","deliver1","observe","evict"],"reason":"local removed without durable hold"}})) {
    assert.deepEqual(recoveryModel(name), expected);
  }
});
