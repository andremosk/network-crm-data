const test=require('node:test'),assert=require('node:assert/strict');
const {canonicalMessageBody,smsMessageId,directSmsMessages,sourceKeyFor}=require('../lib/text-summaries');
const {prepareGroup,ingestGroup,saveGroup}=require('../lib/group-sms');
const automation=require('../api/automation/text-summaries');
const at='2026-12-14T23:26:06.000Z',sender='phone:+15555550111';
const attachment=(folder,file='IMG_1234.mov')=>`/Users/example/Library/Messages/Attachments/${folder}/${file}\nhttps://example.invalid/project`;

test('attachment folder changes do not change message identity; filenames, text, author and time still matter',()=>{
  const first=attachment('0f/15/old-guid'),second=attachment('bc/12/new-guid');
  assert.equal(canonicalMessageBody(first),'[attachment:IMG_1234.mov]\nhttps://example.invalid/project');
  assert.equal(smsMessageId(at,sender,first),smsMessageId(at,sender,second));
  for(const body of [attachment('bc/12/new-guid','OTHER.mov'),second+'\nA new work offer.'])assert.notEqual(smsMessageId(at,sender,first),smsMessageId(at,sender,body));
  assert.notEqual(smsMessageId(at,sender,first),smsMessageId(at,'phone:+15555550222',first));
  assert.notEqual(smsMessageId(at,sender,first),smsMessageId('2026-12-14T23:26:07Z',sender,first));
  assert.equal(canonicalMessageBody('https://example.invalid/Library/Messages/Attachments/one/file.mov'),'https://example.invalid/Library/Messages/Attachments/one/file.mov');
  assert.equal(canonicalMessageBody('/Users/example/Documents/project.txt'),'/Users/example/Documents/project.txt');
});

test('direct identities bind the source contact and preserve genuine message edits',()=>{
  const raw={at,isSelf:false,body:attachment('old')};
  const first=directSmsMessages([raw],'1')[0];
  assert.equal(first.id,directSmsMessages([{...raw,body:attachment('new')}],'1')[0].id);
  assert.notEqual(first.id,directSmsMessages([raw],'2')[0].id);
  assert.notEqual(first.id,directSmsMessages([{...raw,isSelf:true}],'1')[0].id);
  assert.notEqual(first.id,directSmsMessages([{...raw,body:raw.body+'\nReady to proceed.'}],'1')[0].id);
  assert.equal(first.body,raw.body);
  assert.throws(()=>directSmsMessages([{...raw,isSelf:undefined}],'1'),/Invalid/);
});

test('old group evidence bridges pre-fix attachment hashes without replaying approved messages',async()=>{
  const old={at,senderKey:sender,body:attachment('old')};
  const source={sourceKey:'new-scan',messages:[{at,senderHandle:sender.slice(6),senderLabel:'Example Person',body:attachment('new')}]};
  const results=[[],[{message_ids:[sourceKeyFor(`${at}\n${sender}\n${old.body}`)]}],[],[{conversation_context:{evidenceMessages:[old]}}]];
  const result=await ingestGroup(async()=>results.shift()||[],source,{threadKey:'a'.repeat(64)},[],{
    summarizeGroup:()=>{throw Error('Do not resummarize a previously seen source');},
    saveGroup:()=>{throw Error('Do not insert another proposal');}
  });
  assert.equal(result.status,'duplicate');
});

test('direct rescan filters already-claimed sources before AI and retains just the new reply',async()=>{
  const old={at,isSelf:false,body:attachment('old')},reply={at:'2026-12-14T23:30:00Z',isSelf:false,body:'The client approved the dashboard proposal.'};
  let modelInput,writes=0;
  const handler=automation.createHandler({auth:()=>true,ensureSchema:async()=>{},getSql:()=>async(strings,...values)=>{
    const query=strings.join('?');
    if(query.includes('SELECT record_id, payload'))return [{record_id:'1',payload:{name:'Example Person'}}];
    if(query.includes('SELECT message_id FROM'))return [{message_id:directSmsMessages([old],'1')[0].id}];
    if(query.includes('WITH claimed AS')){writes++;return [{id:'99'}];}
    return [];
  },summarizeTranscript:async input=>{modelInput=input;return 'The client approved the dashboard proposal.';}});
  const request=messages=>({method:'POST',body:{contactId:'1',sourceKey:'changed-export',startedAt:at,endedAt:reply.at,transcript:'original transcript',messages}});
  const response=()=>({setHeader(){},status(code){this.code=code;return this;},json(body){this.body=body;return this;}});
  const duplicate=response();await handler(request([{...old,body:attachment('new')}]),duplicate);
  assert.equal(duplicate.body.status,'duplicate');assert.equal(modelInput,undefined);assert.equal(writes,0);
  const fresh=response();await handler(request([{...old,body:attachment('new')},reply]),fresh);
  assert.equal(fresh.body.status,'pending');assert.equal(writes,1);
  assert.match(modelInput.transcript,/client approved/);assert.doesNotMatch(modelInput.transcript,/IMG_1234/);
  assert.match(modelInput.priorContext,/IMG_1234/);
});

test('SQL message claims prevent different batches from creating duplicate direct/group proposals', {skip:!process.env.CRM_SQL_INTEGRATION},async()=>{
  const {getSql}=require('../lib/crm-db'),sql=getSql();const operations=[];
  const capture=async(strings,...values)=>{operations.push({text:strings.reduce((text,part,index)=>text+(index?'$'+index:'')+part,''),values});return [];};
  const messages=directSmsMessages([{at,isSelf:false,body:attachment('one')}],'1');
  await automation.saveDirectSummary(capture,{contactId:'1',sourceKey:'direct-one',summary:'First',messages});
  await automation.saveDirectSummary(capture,{contactId:'1',sourceKey:'direct-two',summary:'Duplicate',messages:directSmsMessages([{at,isSelf:false,body:attachment('two')}],'1')});
  await automation.saveDirectSummary(capture,{contactId:'1',sourceKey:'direct-reply',summary:'New reply',messages:directSmsMessages([{at:'2026-12-14T23:30:00Z',isSelf:false,body:'A new reply about the project.'}],'1')});
  const group=prepareGroup({messages:[{at,senderHandle:sender.slice(6),senderLabel:'Example Person',body:attachment('one')}]});
  for(const root of ['group-one','group-two'])await saveGroup(capture,{sourceKey:root,threadKey:'thread',messages:group.messages,startedAt:at,endedAt:at,
    drafts:[{contact_id:'1',source_key:root+'-child',summary:'Group update',started_at:at,ended_at:at,context:{analysisVersion:2,participantKey:sender,evidenceMessages:group.messages}}]});
  const results=await sql.transaction([
    sql.query('CREATE TEMP TABLE crm_sms_message_claims(scope text,message_id text,sender_key text,PRIMARY KEY(scope,message_id)) ON COMMIT DROP'),
    sql.query("CREATE TEMP TABLE crm_text_group_receipts(source_key text PRIMARY KEY,thread_key text,message_ids jsonb) ON COMMIT DROP"),
    sql.query("CREATE TEMP TABLE crm_text_summaries(id bigserial PRIMARY KEY,contact_id text,source_key text UNIQUE,summary text,conversation_started_at timestamptz,conversation_ended_at timestamptz,message_count int,conversation_context jsonb,status text DEFAULT 'pending',reviewed_at timestamptz) ON COMMIT DROP"),
    ...operations.map(op=>sql.query(op.text,op.values)),
    sql.query('SELECT source_key FROM crm_text_summaries ORDER BY id')
  ]);
  assert.equal(results[3].length,1);assert.equal(results[4].length,0);assert.equal(results[5].length,1);
  assert.equal(results[6][0].inserted,1);assert.equal(results[7][0].inserted,0);
  assert.deepEqual(results[8].map(row=>row.source_key),['direct-one','direct-reply','group-one-child']);
});
