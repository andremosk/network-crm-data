// Optional Playwright check. Fictional contacts only; no real CRM requests.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('playwright');
const root=path.resolve(__dirname,'..');
async function main(){
 const css=fs.readFileSync(path.join(root,'index.html'),'utf8').match(/<style>([\s\S]*?)<\/style>/)[1];
 fs.mkdirSync(path.join(root,'outputs'),{recursive:true});const browser=await chromium.launch({headless:true});
 try {for(const [name,width,height] of [['desktop',1280,1000],['phone',390,844],['small-phone',375,812],['large-phone',430,932]]){
  const page=await browser.newPage({viewport:{width,height}}),requests=[],errors=[];page.on('pageerror',e=>errors.push(e.message));
  const dad={id:1,name:'Existing Family Member',phone:'+15555550100',notes:'Preserve existing note'};
  const sam={id:101,name:'Sam Example',tier:1,phone:'+15555550111',notes:'Cousin',_syncVersion:1};
  const members=[{key:'phone:+15555550100',handle:'+15555550100',label:'Dad',contactId:'1',contactName:dad.name,matchMethod:'confirmed',messageCount:3},
    {key:'phone:+15555550111',handle:'+15555550111',label:'Sam Example',contactId:null,matchMethod:'unmatched',messageCount:13},
    {key:'phone:+15555550222',handle:'+15555550222',label:'Taylor Example',contactId:null,matchMethod:'unmatched',messageCount:2},
    {key:'label:'+'a'.repeat(64),handle:'',label:'Dad',contactId:'1',matchMethod:'thread_alias',aliasOf:'phone:+15555550100',messageCount:1},
    {key:'email:existing@example.invalid',handle:'existing@example.invalid',label:'Existing Family Member',contactId:'1',matchMethod:'number_or_email',messageCount:1}];
  const summaries=[1,2].map((actor,i)=>({id:91+i,contact_id:null,summary:'A proposed conversation note.',conversation_ended_at:'2026-12-09T18:00:00Z',
    conversation_context:{isGroup:true,analysisVersion:2,rootSourceKey:'family-thread',title:'Family project conversation',members,participantKey:members[actor].key,evidenceMessages:[]}}));
  await page.route('https://crm.test/**',route=>{
   const p=new URL(route.request().url()).pathname;
   if(p==='/')return route.fulfill({contentType:'text/html; charset=utf-8',body:`<style>${css}</style><div id="ghSyncBar"></div><script>window.contacts=${JSON.stringify([dad])};window.toast=()=>{};</script>`});
   if(route.request().method()==='PATCH'){
    const data=route.request().postDataJSON();requests.push(data);
    if(data.action==='create'&&data.participantKey===members[2].key)return route.fulfill({status:409,json:{error:{message:'An existing contact may match.'},candidates:[dad]}});
    const member=members.find(m=>m.key===data.participantKey);
    if(member)Object.assign(member,{contactId:String(data.action==='create'?sam.id:data.contactId),matchMethod:'confirmed'});
    return route.fulfill({json:data.action==='create'?{status:'created',contact:sam}:{status:'matched',members}});
   }
   if(p.endsWith('communication-proposals'))return route.fulfill({json:{proposals:[]}});
   if(p.endsWith('gmail-review-sync'))return route.fulfill({json:{}});
   return route.fulfill({json:{summaries,conversations:[],engagements:[]}});
  });
  await page.goto('https://crm.test/');await page.addScriptTag({content:fs.readFileSync(path.join(root,'text-summary-review.js'),'utf8')});
  await page.evaluate(()=>{window.registerCloudContact=record=>{const existing=contacts.find(c=>String(c.id)===String(record.id));if(existing)return existing;contacts.push(record);return record;};});
  await page.evaluate(()=>openTextReview());
  await page.locator('#textReviewSummary_91').fill('My edited summary — retain this draft.');
  assert.equal(await page.locator('#smsKnownPanel_91').getAttribute('open'),null);
  assert.equal(await page.locator('#smsNeedsTitle_91').textContent(),'Confirm participants (2)');
  assert.equal(await page.locator('#smsKnownTitle_91').textContent(),'Matched participants (2)');
  assert.equal(await page.locator('#smsMemberRow_91_3').isVisible(),false);
  assert.equal(await page.locator('#smsMemberRow_91_4').getByRole('button',{name:'Save match',exact:true}).count(),0);
  await page.locator('#smsKnownTitle_91').click();
  const savedRow=page.locator('#smsMemberRow_91_0');
  assert.ok((await savedRow.textContent()).includes('Saved'));
  assert.equal(await savedRow.getByRole('button',{name:'Save match',exact:true}).count(),0);
  await savedRow.getByRole('button',{name:'Change match for Dad',exact:true}).click();
  await page.locator('#smsMemberMatch_91_0').fill('Discard this edit');
  await savedRow.getByRole('button',{name:'Cancel',exact:true}).click();
  assert.ok((await savedRow.textContent()).includes(dad.name));assert.equal(requests.length,0);
  assert.equal(await page.locator('#textReviewSummary_91').inputValue(),'My edited summary — retain this draft.');
  await page.locator('#smsCreateToggle_91_1').click();
  assert.equal(await page.locator('#smsCreate_91_1_name').inputValue(),'Sam Example');
  assert.equal(await page.locator('#smsCreateForm_91_1 input[readonly]').inputValue(),'+15555550111');
  await page.locator('#smsCreate_91_1_tier').selectOption('1');await page.locator('#smsCreate_91_1_note').fill('Cousin');
  assert.equal(await page.locator('#textReviewContent').evaluate(e=>e.scrollWidth>e.clientWidth+1),false);
  await page.screenshot({path:path.join(root,`outputs/sms-create-${name}.png`)});
  await page.locator('#smsCreateForm_91_1').getByRole('button',{name:'Create & match',exact:true}).click();
  await page.waitForFunction(()=>document.getElementById('smsMemberStatus_91_1')?.textContent.startsWith('Confirmed match'));
  assert.equal(requests[0].contact.name,'Sam Example');assert.equal(requests[0].contact.tier,1);assert.equal(requests[0].contact.note,'Cousin');
  assert.equal(await page.locator('#textReviewSummary_91').inputValue(),'My edited summary — retain this draft.');
  assert.ok((await page.locator('#groupContact_91').inputValue()).includes('[101]'));
  assert.equal(await page.evaluate(()=>contacts.length),2);assert.equal(requests.some(r=>r.action==='approve'),false);
  assert.equal(await page.locator('#smsCreateToggle_91_1').count(),0);
  assert.equal(await page.locator('#smsMemberRow_91_1').getByRole('button',{name:'Save match',exact:true}).count(),0);
  await page.locator('#smsCreateToggle_91_2').click();
  await page.locator('#smsCreate_91_2_note').fill('Unrelated profile draft, preserve this.');
  await page.locator('#smsMemberRow_91_1').getByRole('button',{name:'Change match for Sam Example',exact:true}).click();
  await page.locator('#smsMemberMatch_91_1').fill(`${dad.name} [${dad.id}]`);
  await page.locator('#smsMemberRow_91_1').getByRole('button',{name:'Save match',exact:true}).click();
  await page.waitForFunction(()=>!document.getElementById('smsMemberMatch_91_1'));
  assert.equal(requests.at(-1).contactId,'1');
  assert.equal(await page.locator('#textReviewSummary_91').inputValue(),'My edited summary — retain this draft.');
  assert.equal(await page.locator('#smsCreate_91_2_note').inputValue(),'Unrelated profile draft, preserve this.');
  await page.locator('#smsCreateForm_91_2').getByRole('button',{name:'Create & match',exact:true}).click();
  await page.locator('#smsCreate_91_2_error').getByRole('button',{name:'Use Existing Family Member',exact:true}).click();
  await page.waitForFunction(()=>document.getElementById('smsMemberStatus_91_2')?.textContent.startsWith('Confirmed match'));
  assert.equal(await page.evaluate(()=>contacts.length),2);assert.equal(await page.evaluate(()=>contacts[0].notes),'Preserve existing note');
  await page.evaluate(()=>openTextReview());
  assert.ok((await page.locator('#smsMemberControls_91_1').textContent()).includes(dad.name));
  assert.equal(await page.locator('#smsMemberMatch_91_1').count(),0);
  assert.equal(await page.locator('#smsNeedsPanel_91').isVisible(),false);
  assert.equal(await page.locator('#smsKnownPanel_91').getAttribute('open'),null);
  assert.deepEqual(errors,[]);console.log(`PASS ${name}: saved matches, change/cancel, reload, draft preservation, explicit create, duplicate reuse`);await page.close();
 }}finally{await browser.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
