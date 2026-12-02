const test=require('node:test'),assert=require('node:assert/strict');
const limits=require('../lib/email-review-limits');
const {runGmailReviewSync}=require('../lib/gmail-review-sync');
const noop=require('./helpers/email-limits');

test('limits reset on New York dates and charge actual usage conservatively',()=>{
  assert.deepEqual(limits.periods(new Date('2027-01-01T01:00:00Z')),{day:'2026-12-31',month:'2026-12'});
  assert.deepEqual(limits.periods(new Date('2027-01-01T05:00:00Z')),{day:'2027-01-01',month:'2027-01'});
  assert.equal(limits.usageMicros({input_tokens:1000,output_tokens:200}),200);
  assert.equal(limits.usageMicros(),11500);
  assert.equal(limits.usageMicros({rejected:true}),0);
});

function fixture(reason) {
  const checkpoints=[],held=[];let calls=0,gets=0;
  const deps={limits:{...noop,claim:async()=>({allowed:false,reason})},
    getAccessToken:async()=> 'test',loadSyncState:async()=>({review_version:2,last_successful_at:'2026-12-01T00:00:00Z'}),
    listMessages:async()=>({messages:[{id:'queued'}]}),loadEngagementContext:async()=>[],loadRetries:async()=>[],
    alreadyReviewed:async()=>false,retryCount:async()=>0,holdReview:async(_sql,_mailbox,id)=>held.push(id),
    getMessage:async()=>{gets++;throw Error('must not fetch');},assessEmail:async()=>{calls++;},
    saveSyncState:async(_sql,_mailbox,checkpoint,progress)=>checkpoints.push({checkpoint,progress})};
  return {deps,checkpoints,held,counts:()=>({calls,gets})};
}
for(const reason of ['monthly_budget','daily_limit','busy'])test(`${reason} stops provider calls and preserves the exact Gmail page/window`,async()=>{
  const f=fixture(reason);
  const result=await runGmailReviewSync({sql:{},env:{NETWORK_CRM_GMAIL_MAILBOX:'andre@example.invalid'},dependencies:f.deps});
  assert.equal(result.paused,reason);assert.equal(result.has_more,true);
  assert.equal(f.checkpoints.at(-1).checkpoint,'2026-12-01T00:00:00Z');
  assert.equal(f.checkpoints.at(-1).progress.nextPageToken,'');
  assert.equal(f.checkpoints.at(-1).progress.until,f.checkpoints[0].progress.until);
  assert.deepEqual(f.counts(),{calls:0,gets:0});
});
test('exhausted messages stay durably held, not silently discarded or retried',async()=>{
  const f=fixture('retry_limit');
  const result=await runGmailReviewSync({sql:{},env:{NETWORK_CRM_GMAIL_MAILBOX:'andre@example.invalid'},dependencies:f.deps});
  assert.deepEqual(f.held,['queued']);assert.equal(result.retry_exhausted,1);assert.equal(result.has_more,false);
  assert.deepEqual(f.counts(),{calls:0,gets:0});
});

test('SQL reservations enforce shared budgets, daily limits, one retry and once-only settlement', {skip:process.env.CRM_SQL_INTEGRATION!=='1'},async()=>{
  const {getSql}=require('../lib/crm-db');const db=getSql(),plan=[],indices={};
  const tag=(strings,...values)=>({text:strings.reduce((s,x,i)=>s+(i?'$'+i:'')+x,''),values});
  const fake=async(strings,...values)=>{plan.push(tag(strings,...values));return [{used:0,daily:0,exhausted:0,held:[]}];};
  fake.query=(text,values=[])=>({text,values});
  fake.transaction=async queries=>{plan.push(...queries);return [[],[],[],[{allowed:true}]];};
  await limits.ensureSchema(fake);
  for(const query of plan)query.text=query.text.replace('CREATE TABLE IF NOT EXISTS','CREATE TEMP TABLE')+' ON COMMIT DROP';
  plan.push(fake.query('CREATE TEMP TABLE crm_gmail_review_retries(mailbox_email text,message_id text,attempts int,next_attempt_at timestamptz) ON COMMIT DROP'));
  const mailbox='fictional@example.invalid',now=new Date('2026-12-02T17:00:00Z');
  plan.push(fake.query("INSERT INTO crm_email_review_budget VALUES($1,'2026-12',4980000)",[mailbox]));
  const claim=async(name,id,failures=0)=>{const r=await limits.claim(fake,mailbox,id,now,failures);indices[name]=plan.length-1;return r;};
  const first=await claim('first','one');
  await claim('overBudget','two');
  await limits.settle(fake,mailbox,'one',first,{input_tokens:1000,output_tokens:200});
  await limits.settle(fake,mailbox,'one',first,{input_tokens:1000,output_tokens:200});
  plan.push(fake.query('SELECT used_micros FROM crm_email_review_budget'));indices.settled=plan.length-1;
  await claim('afterRefund','two');
  plan.push(fake.query('UPDATE crm_email_review_budget SET used_micros=0'));
  plan.push(fake.query('UPDATE crm_email_review_days SET new_emails=500'));
  await claim('daily','three');
  const retry=await claim('retry','one',1);
  await limits.settle(fake,mailbox,'one',retry,{input_tokens:100,output_tokens:10});
  await claim('exhausted','one',1);
  await claim('legacyExhausted','legacy',3);
  plan.push(fake.query('SELECT new_emails FROM crm_email_review_days'));indices.dailyCount=plan.length-1;
  await limits.status(fake,mailbox,now);indices.status=plan.length-1;
  const results=await db.transaction(plan.map(q=>db.query(q.text,q.values)));
  assert.equal(results[indices.first][0].allowed,true);
  assert.equal(results[indices.overBudget][0].reason,'monthly_budget');
  assert.equal(Number(results[indices.settled][0].used_micros),4980200);
  assert.equal(results[indices.afterRefund][0].allowed,true);
  assert.equal(results[indices.daily][0].reason,'daily_limit');
  assert.equal(results[indices.retry][0].allowed,true);
  assert.equal(results[indices.exhausted][0].reason,'retry_limit');
  assert.equal(results[indices.legacyExhausted][0].reason,'retry_limit');
  assert.equal(results[indices.dailyCount][0].new_emails,500);
  assert.equal(Number(results[indices.status][0].daily),500);
  assert.equal(results[indices.status][0].exhausted,0);
});
