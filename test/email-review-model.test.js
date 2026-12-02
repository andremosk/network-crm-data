const test = require('node:test');
const assert = require('node:assert/strict');
const {assessEmail, EMAIL_REVIEW_MODEL, REVIEW_VERSION} = require('../lib/business-email-review');

test('oversized context cannot exceed the reserved short-context budget',async()=>{
  let calls=0;
  await assert.rejects(assessEmail({bodyText:'x'.repeat(60001)}, {people:[],engagements:[]},
    {ANTHROPIC_API_KEY:'test'},async()=>{calls++;}),/bounded review size/);
  assert.equal(calls,0);
});

test('new email assessments and retries use Haiku 5.5 with bounded output and effort', async () => {
  for(const retry of [false,true]) {
    let sent;
    const result=await assessEmail({bodyText:'Fictional scheduling message',sender:{},recipients:[]},
      {people:[],engagements:[]},{ANTHROPIC_API_KEY:'test-only'},async(_url,options)=>{
        sent=JSON.parse(options.body);
        return {ok:true,json:async()=>({content:[
          {type:'thinking',thinking:'',signature:'opaque-test'},
          {type:'text',text:JSON.stringify({relevant:false,category:'none',actions:[]})}
        ]})};
      },{retry});
    assert.equal(sent.model,'claude-haiku-5-5');assert.equal(sent.model,EMAIL_REVIEW_MODEL);
    assert.equal(sent.max_tokens,3000);assert.equal(sent.output_config.effort,retry?'medium':'low');
    assert.equal(sent.temperature,undefined);assert.equal(sent.top_p,undefined);
    assert.equal(result.relevant,false);
  }
  assert.equal(REVIEW_VERSION,2); // No model-upgrade replay of previously screened emails.
});
