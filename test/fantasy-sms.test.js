const test = require('node:test');
const assert = require('node:assert/strict');
const {isFantasyOnly, isFilteredSmsReview, summarizeTranscript} = require('../lib/text-summaries');
const {prepareGroup, validateUpdates, ingestGroup} = require('../lib/group-sms');
const review=require('../api/crm/text-summaries');

test('fantasy wins, league money, trades and roster decisions are not CRM milestones', async () => {
  for (const text of [
    'Happy Thanksgiving! Thankful for being the only 3x champion and better than you at fantasy. Friends for 20 years!',
    'Fantasy football league dues are $200. Send the winner his payout.',
    'FAAB budget is low. Which waiver wire claim should I make?',
    'Fantasy trade proposal: two players for your quarterback.',
    'Acknowledged he checked a player’s Yahoo update but did not check social media for news about a retirement announcement.',
    'A player’s high ankle injury creates pressure on the backup players but could catalyze growth for tournament time.',
    'Matt acknowledged being out of playoff contention after a costly draft-day QB retirement decision, and regretted that trade.',
    'Rob proposed an Onslow Sportsbook with AI-powered betting on league matchups, needing an injury monitoring plugin.',
    'Kern shared a Week 15 preview for the Alumni League with matchup analysis and playoff implications; proposed game-by-game betting lines.',
    'Our fantasy football project scope is an AI injury monitoring plugin for league matchups.',
    'Fantasy football introduction of new waiver rules and league payouts.',
    'The quarterback needs surgery after his high-ankle injury.'
  ]) {
    assert.equal(isFantasyOnly(text), true);
    // No model key or network required: irrelevant content is rejected before inference.
    assert.equal(await summarizeTranscript({transcript:text}), 'SKIP');
  }
});

test('separate business and meaningful personal news survive in fantasy threads', () => {
  for (const text of [
    'My fantasy lineup is terrible. Would you be interested in some contract work?',
    'Fantasy playoffs soon. Can I introduce you to Lisa about her company?',
    'After fantasy draft night, our client asked for a new dashboard.',
    'I will miss fantasy draft night because Dave and I are taking a vacation.',
    'Forget fantasy: I got laid off and am looking for a new job.',
    'Our sportsbook client wants to hire you for a paid consulting project to build an injury monitoring dashboard.',
    'Our fantasy lineup is bad, but our client needs an AP/AR dashboard.'
  ]) assert.equal(isFantasyOnly(text), false);
});

function groupUpdate(newText, summary) {
  const group = prepareGroup({members:[{handle:'+15555550111',label:'Example Person'}], messages:[
    {at:'2026-11-26T14:00:00Z',isSelf:true,body:'Can I introduce you to Lisa about her business?'},
    {at:'2026-11-27T14:00:00Z',senderHandle:'+15555550111',senderLabel:'Example Person',body:newText}
  ]});
  const result = {updates:[{participantKey:group.messages[1].senderKey,relevant:true,category:'relationship',summary,
    evidence:group.messages.map(m=>({messageId:m.id,quote:m.body}))}]};
  return validateUpdates(result,group.members,group.messages,[group.messages[1].id]);
}

test('old business context cannot rescue fresh fantasy bragging or hallucinated business framing', () => {
  assert.equal(groupUpdate('I am the only 3x fantasy champion! Happy Thanksgiving!',
    'Person shared a durable relationship milestone: three fantasy championships.').length,0);
  assert.equal(groupUpdate('Fantasy football league dues are $200.',
    'Person discussed a business payment.').length,0);
});

test('fresh business acceptance and mixed-topic work offers still qualify', () => {
  assert.equal(groupUpdate('Yes, please make that introduction.', 'Person accepted the introduction to Lisa.').length,1);
  assert.equal(groupUpdate('Fantasy playoffs soon. Would you be interested in some contract work?',
    'Person offered contract work; scope remains to be discussed.').length,1);
});

test('athlete news and hobby tooling cannot be reframed as professional or relationship updates',()=>{
  for(const [source,summary] of [
    ['A player retired and I only checked his Yahoo update.','Discussed professional career planning and retirement.'],
    ['Build an AI-powered league sportsbook with injury monitoring plugins.','A new business project proposal for automation.'],
    ['Out of playoff contention because of a draft-day QB retirement.','Shared an important personal milestone.']
  ])assert.equal(groupUpdate(source,summary).length,0);
  assert.equal(groupUpdate('Would you be interested in some contract work? My fantasy lineup can wait.',
    'Offered paid consulting work; discuss scope next.').length,1);
});

test('pure new fantasy exchanges are receipted as skipped without calling a model',async()=>{
  const messages=[{at:'2026-12-17T14:00:00Z',senderHandle:'+15555550111',senderLabel:'Example Person',body:'Can we build a league sportsbook with AI betting lines and injury monitoring plugins?'}];
  let saved;
  const result=await ingestGroup(async()=>[],{sourceKey:'sports-only',messages},
    {isGroup:true,threadKey:'a'.repeat(64),title:'Friends'},[],{
      loadParticipantMatches:async()=>[],summarizeGroup:()=>{throw Error('Sports chatter must not consume model tokens');},
      saveGroup:async(_sql,args)=>{saved=args;return [{claimed:1,inserted:0}];}
    });
  assert.equal(result.status,'skipped');assert.deepEqual(saved.drafts,[]);assert.equal(saved.messages.length,1);
});

test('review hides existing fantasy noise without deleting records or hiding real paid opportunities',async()=>{
  const noise={id:1,summary:'Proposed an AI-powered league sportsbook with injury monitoring plugins.',conversation_context:{}};
  const work={id:2,summary:'A sportsbook client wants to hire you for paid consulting work on a dashboard.',conversation_context:{}};
  assert.equal(isFilteredSmsReview(noise),true);assert.equal(isFilteredSmsReview(work),false);
  const queries=[];
  const handler=review.createHandler({auth:()=>true,ensureSchema:async()=>{},getSql:()=>async(strings)=>{
    const query=strings.join('?');queries.push(query);
    return query.includes('SELECT id, contact_id, summary')?[noise,work]:[];
  }});
  const res={setHeader(){},status(code){this.code=code;return this;},json(body){this.body=body;return this;}};
  await handler({method:'GET'},res);
  assert.equal(res.code,200);assert.deepEqual(res.body.summaries.map(item=>item.id),[2]);
  assert.ok(queries.every(query=>!/(UPDATE|DELETE|INSERT)/.test(query)));
});
