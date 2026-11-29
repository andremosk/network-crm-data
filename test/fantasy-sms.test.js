const test = require('node:test');
const assert = require('node:assert/strict');
const {isFantasyOnly, summarizeTranscript} = require('../lib/text-summaries');
const {prepareGroup, validateUpdates} = require('../lib/group-sms');

test('fantasy wins, league money, trades and roster decisions are not CRM milestones', async () => {
  for (const text of [
    'Happy Thanksgiving! Thankful for being the only 3x champion and better than you at fantasy. Friends for 20 years!',
    'Fantasy football league dues are $200. Send the winner his payout.',
    'FAAB budget is low. Which waiver wire claim should I make?',
    'Fantasy trade proposal: two players for your quarterback.'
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
    'Forget fantasy: I got laid off and am looking for a new job.'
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
