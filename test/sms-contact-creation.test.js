const test=require('node:test'),assert=require('node:assert/strict');
const {newContactInput,createSmsContact}=require('../lib/sms-contact-creation');
const {createHandler}=require('../api/crm/text-summaries');
const key='phone:+15555550111';
const response=()=>({setHeader(){},status(code){this.code=code;return this;},json(body){this.body=body;return this;}});

test('new profile input uses the source handle, validates relationship and escapes optional context',()=>{
 const contact=newContactInput({name:'Sam Example',tier:1,phone:'+15559999999',note:'Cousin <script>'},key);
 assert.equal(contact.phone,'+15555550111');assert.equal(contact.tier,1);assert.match(contact.notes,/Cousin &lt;script&gt;/);
 assert.equal(contact.status,null);assert.equal(contact.lastContact,'');assert.equal(contact.clientFitTier,null);
 assert.equal(newContactInput({name:'Sam',email:'invented@example.invalid'},'email:source@example.invalid').email,'source@example.invalid');
 for(const data of [{name:''},{name:'Sam',tier:9},{name:'Sam',email:'invalid'}])assert.throws(()=>newContactInput(data,key));
 assert.throws(()=>newContactInput({name:'Sam'},'label:unknown'));
});

test('profile creation is authenticated, roster-bound, explicit and independent of summary approval',async()=>{
 let writes=0;
 const handler=createHandler({auth:()=>true,ensureSchema:async()=>{},getSql:()=>async()=>[{conversation_context:{members:[{key}]}}],
   createSmsContact:async(_sql,input)=>{writes++;assert.equal(input.data.phone,'+15555550111');assert.equal(input.data.notes,'');return{status:'created',contact:{data:{...input.data,id:101},version:1,updatedAt:new Date().toISOString()}};}});
 const res=response();await handler({method:'PATCH',body:{resource:'participant',action:'create',id:1,participantKey:key,contact:{name:'Sam Example'}}},res);
 assert.equal(res.code,200);assert.equal(res.body.contact.id,101);assert.equal(res.body.contact._syncVersion,1);assert.equal(writes,1);
 const wrong=response();await handler({method:'PATCH',body:{resource:'participant',action:'create',id:1,participantKey:'phone:+15555559999',contact:{name:'Other'}}},wrong);
 assert.equal(wrong.code,400);assert.equal(writes,1);
 const denied=response();await createHandler({auth:()=>false,getSql:()=>{throw Error('must not access DB');}})({method:'PATCH'},denied);assert.equal(denied.code,401);
});

test('duplicates are offered for confirmation and stale reviews cannot create profiles',async()=>{
 for(const status of ['duplicate_candidates','stale']){
  const handler=createHandler({auth:()=>true,ensureSchema:async()=>{},getSql:()=>async()=>[{conversation_context:{members:[{key}]}}],
    createSmsContact:async()=>({status,candidates:[{data:{id:1,name:'Existing Sam'},version:2}]})});
  const res=response();await handler({method:'PATCH',body:{resource:'participant',action:'create',id:1,participantKey:key,contact:{name:'Sam'}}},res);
  assert.equal(res.code,409);if(status==='duplicate_candidates')assert.equal(res.body.candidates[0].id,1);
 }
});

test('serialization conflicts retry the entire create transaction rather than partially saving',async()=>{
 let calls=0;
 const fake={query:()=>({}),transaction:async(_queries,options)=>{
  assert.equal(options.isolationLevel,'Serializable');
  if(++calls===1){const error=Error('conflict');error.code='40001';throw error;}
  return [[],[{status:'matched',contact:{data:{id:101}}}]];
 }};
 const result=await createSmsContact(fake,{id:1,key,data:newContactInput({name:'Sam Example'},key)});
 assert.equal(calls,2);assert.equal(result.status,'matched');
});

test('server-created contacts are registered without a second create or clobbering local edits',()=>{
 const fs=require('node:fs'),vm=require('node:vm');
 const contacts=[{id:1,name:'Locally edited'}],versions=new Map(),prints=new Map();let saved;
 const ctx={window:{},document:{getElementById:()=>null},localStorage:{getItem:()=>null,setItem:(k,v)=>{saved=v;}},
   setTimeout(){},console,fetch:async()=>({status:401}),contacts,cloudContactVersions:versions,cloudContactFingerprints:prints,
   cloudLocalRevision:0,currentView:'contacts'};
 vm.runInNewContext(fs.readFileSync('cloud-sync.js','utf8'),ctx);
 ctx.window.registerCloudContact({id:101,name:'Sam Example',_syncVersion:1});
 assert.equal(contacts.length,2);assert.equal(versions.get('101'),1);assert.ok(prints.has('101'));assert.equal(ctx.cloudLocalRevision,1);
 ctx.window.registerCloudContact({id:1,name:'Older cloud name',_syncVersion:5});
 assert.equal(contacts[0].name,'Locally edited');assert.equal(contacts.length,2);assert.ok(saved.includes('Sam Example'));
});

test('SQL creates once, uses tombstone-safe IDs and binds only the selected participant without approving notes', {skip:process.env.CRM_SQL_INTEGRATION!=='1'},async()=>{
 const db=require('../lib/crm-db').getSql(),plan=[],index={};
 const fake={query:(text,values=[])=>({text,values}),transaction:async queries=>{plan.push(...queries);return [[],[{status:'created'}]];}};
 const members=[{key,label:'Sam Example'},{key:'phone:+15555550222',label:'Taylor Example'},{key:'phone:+15555550333',label:'Existing Person'}];
 const source={analysisVersion:2,isGroup:true,members,participantKey:key};
 const add=(text,values=[])=>plan.push({text,values});
 add('CREATE TEMP TABLE crm_records(record_type text,record_id text,payload jsonb,version bigint DEFAULT 1,updated_at timestamptz DEFAULT NOW(),PRIMARY KEY(record_type,record_id)) ON COMMIT DROP');
 add('CREATE TEMP TABLE crm_deleted_records(record_type text,record_id text) ON COMMIT DROP');
 add('CREATE TEMP TABLE crm_sms_participant_matches(participant_key text PRIMARY KEY,contact_id text,updated_at timestamptz DEFAULT NOW()) ON COMMIT DROP');
 add('CREATE TEMP TABLE crm_text_summaries(id bigint PRIMARY KEY,status text,summary text,conversation_context jsonb,contact_id text) ON COMMIT DROP');
 add("INSERT INTO crm_records(record_type,record_id,payload) VALUES('contact','5',$1::jsonb)",[JSON.stringify({id:5,name:'Existing Person',phone:'+15555550333',notes:'Keep this note'})]);
 add("INSERT INTO crm_deleted_records VALUES('contact','100')");
 add("INSERT INTO crm_text_summaries VALUES(1,'pending','Sam proposed note',$1::jsonb,NULL),(2,'pending','Taylor proposed note',$2::jsonb,NULL)",[JSON.stringify(source),JSON.stringify({...source,participantKey:members[1].key})]);
 async function create(name,k,data,id=1){await createSmsContact(fake,{id,key:k,data:newContactInput(data,k)});index[name]=plan.length-1;}
 await create('first',key,{name:'Sam Example',tier:1,note:'Cousin'});
 await create('repeat',key,{name:'Sam Example'});
 await create('second',members[1].key,{name:'Taylor Example'});
 await create('duplicate',members[2].key,{name:'A different label'});
 await create('stale',key,{name:'Sam Example'},99);
 add('SELECT record_id,payload FROM crm_records ORDER BY record_id');index.records=plan.length-1;
 add('SELECT status,summary,contact_id FROM crm_text_summaries ORDER BY id');index.summaries=plan.length-1;
 const results=await db.transaction(plan.map(q=>db.query(q.text,q.values)),{isolationLevel:'Serializable'});
 assert.equal(results[index.first][0].status,'created');assert.equal(results[index.first][0].contact.data.id,101);
 assert.equal(results[index.repeat][0].status,'matched');assert.equal(results[index.repeat][0].contact.data.id,101);
 assert.equal(results[index.second][0].contact.data.id,102);
 assert.equal(results[index.duplicate][0].status,'duplicate_candidates');assert.equal(results[index.stale][0].status,'stale');
 assert.equal(results[index.records].length,3);assert.equal(results[index.records].find(r=>r.record_id==='5').payload.notes,'Keep this note');
 assert.match(results[index.records].find(r=>r.record_id==='101').payload.notes,/Cousin/);
 assert.ok(results[index.summaries].every(s=>s.status==='pending'));assert.equal(results[index.summaries][0].contact_id,'101');assert.equal(results[index.summaries][1].contact_id,'102');
});
