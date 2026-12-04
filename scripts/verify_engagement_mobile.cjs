// Optional browser regression: NODE_PATH must include Playwright. Fictional data only.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('playwright');
const core=require('../engagement-core');
const root=path.resolve(__dirname,'..'),html=fs.readFileSync(path.join(root,'index.html'),'utf8');
const css=html.match(/<style>([\s\S]*?)<\/style>/)[1];
const header=html.slice(html.indexOf('<div class="topbar">'),html.indexOf('<div class="cloud-login-overlay"'));
const rows=[
 {id:1,title:'Library Teaching Work',isGroup:true,status:'lead',organization:'Regional Library Programs and Community Learning Services',currentState:'Umbrella for library AI teaching engagements, including introductory sessions, staff workshops and follow-up community learning.',nextMilestone:'Confirm the next round of teaching dates with the participating library directors.',nextMilestoneDate:'2026-11-16'},
 {id:2,title:'Library introductory AI teaching session and practical staff development workshop',groupId:'1',status:'decision_pending',organization:'Long Island Community Library and Learning Center',currentState:'Curriculum and staff preview are ready; awaiting agreement on the audience and room setup.',nextMilestone:'Preview the curriculum with the library team and confirm accessibility arrangements.',nextMilestoneDate:'2026-11-18'},
 {id:3,title:'Lilac Accountants — EMR-to-dashboard automation across several client systems',status:'lead',organization:'Lilac Accountants',currentState:'Scope clarified: one Prompt, two SimplePractice and one Jane client, plus future expansion as new clients are signed.',nextMilestone:'Review permissions and confirm the first dashboard pilot.',nextMilestoneDate:'2026-12-14'},
 {id:4,title:'Heat Load Calculator Widget with Google Earth Integration and Embedded Website Delivery',status:'proposal',organization:'Direction Spine and Supplies — Regional Engineering Division',currentState:'Widget in development; client requesting UI and content changes before the next review.',nextMilestone:'Confirm the revised scope, outstanding design decisions and next working session.',nextMilestoneDate:'2026-11-20'},
 {id:5,title:'IndustrialConnectedOperationsAndManufacturingWorkflowArchitecture',status:'lead',organization:'Manufacturing Operations Partnership',currentState:'Exploratory assessment with multiple systems and workstreams.',nextMilestone:'Discovery discussion',nextMilestoneDate:''}
].map(core.withDefaults);
async function main(){
 fs.mkdirSync(path.join(root,'outputs'),{recursive:true});
 const browser=await chromium.launch({headless:true});
 try {for(const width of [375,390,430,1440]){
  const page=await browser.newPage({viewport:{width,height:900}}),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('https://crm.test/**',route=>{
   const u=new URL(route.request().url());
   if(u.pathname==='/icons/connected-n.svg')return route.fulfill({contentType:'image/svg+xml',body:fs.readFileSync(path.join(root,u.pathname))});
   return route.fulfill({contentType:'text/html; charset=utf-8',body:`<meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style>${header}<div class="body-wrap"><aside class="sidebar" id="engagementsSidebar"></aside><main class="main-panel" id="engagementsView"></main></div><div class="detail-panel" id="engagementDetailPanel"></div>`});
  });
  await page.goto('https://crm.test/');
  await page.addScriptTag({content:fs.readFileSync(path.join(root,'engagement-core.js'),'utf8')});
  await page.evaluate(items=>{
   window.engagements=items;window.contacts=[];window.selectedEngagementId=null;
   window.esc=v=>String(v??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
   window.fmtDate=v=>v?new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',year:'numeric',timeZone:'UTC'}).format(new Date(v+'T12:00:00Z')):'No date';
   window.saveEngagements=()=>{};window.toggleMobileFilters=close=>document.getElementById('engagementsSidebar').classList.toggle('mobile-open',close?false:undefined);
   window.openSettingsModal=()=>{window.settingsOpened=true;};window.openAddModal=()=>{};
   window.onSearch=()=>window.renderEngagements();window.onSearchKey=()=>{};
   document.getElementById('tab-contacts').classList.remove('active');document.getElementById('tab-engagements').classList.add('active');
   document.getElementById('referrerTrigger').hidden=false;
   const add=document.getElementById('addBtn');add.textContent='+ Add Engagement';add.setAttribute('aria-label','Add engagement');
   document.getElementById('searchInput').placeholder='Search engagements…';
   document.getElementById('ghSyncBar').classList.add('cloud-active','synced');document.getElementById('ghSyncLabel').textContent='Cloud synced';
  },rows);
  await page.addScriptTag({content:fs.readFileSync(path.join(root,'engagements.js'),'utf8')});
  await page.evaluate(()=>renderEngagements());
  const geometry=await page.evaluate(()=>{
   const failures=[];
   for(const row of document.querySelectorAll('.eng-list-row')){
    const r=row.getBoundingClientRect();
    for(const child of row.children){const c=child.getBoundingClientRect();if(c.bottom>r.bottom+1||c.top<r.top-1)failures.push('row content outside bounds');}
    const title=row.querySelector('.eng-title-action');if(title.scrollHeight>title.clientHeight+1)failures.push('title clipped');
   }
   return {failures,overflow:document.documentElement.scrollWidth>innerWidth,headerHeight:document.querySelector('.topbar').getBoundingClientRect().height};
  });
  assert.deepEqual(geometry.failures,[]);assert.equal(geometry.overflow,false);
  if(width<761){
   assert.ok(geometry.headerHeight<=112);
   for(const selector of ['#addBtn','#mobileFiltersBtn','#ghSyncBar','.view-tab','.eng-list-status','.eng-branch-toggle'])assert.ok((await page.locator(selector).first().boundingBox()).height>=44);
   await page.locator('#ghSyncBar').focus();await page.keyboard.press('Enter');assert.equal(await page.evaluate(()=>window.settingsOpened),true);
  }else assert.equal(await page.locator('.eng-list-head').isVisible(),true);
  await page.locator('#eng-branch-toggle-1').click();assert.equal(await page.locator('#eng-branch-1').isVisible(),false);
  await page.locator('#eng-branch-toggle-1').click();assert.equal(await page.locator('#eng-branch-1').isVisible(),true);
  await page.locator('#eng-status-3').scrollIntoViewIfNeeded();await page.locator('#eng-status-3').click();
  const menu=await page.locator('.eng-status-menu').boundingBox();assert.ok(menu.y>=0&&menu.y+menu.height<=900);
  await page.keyboard.press('Escape');assert.equal(await page.locator('.eng-status-menu').count(),0);
  await page.locator('#engagementsView').evaluate(e=>{e.scrollTop=0;});
  const before=(await page.locator('.eng-list-row').first().boundingBox()).y;
  await page.evaluate(()=>setListEngagementStatus(1,'decision_pending'));
  if(width<761){assert.equal((await page.locator('.eng-list-row').first().boundingBox()).y,before);assert.equal(await page.locator('.eng-status-undo').evaluate(e=>getComputedStyle(e).position),'fixed');}
  await page.screenshot({path:path.join(root,`outputs/engagement-mobile-${width}.png`)});
  await page.locator('#eng-status-undo').click();assert.equal(await page.evaluate(()=>engagements.find(e=>e.id===1).status),'lead');
  await page.locator('.eng-title-action').first().focus();await page.keyboard.press('Enter');assert.equal(await page.locator('#engagementDetailPanel').evaluate(e=>e.classList.contains('open')),true);
  assert.deepEqual(errors,[]);console.log(`PASS ${width}px: contained rows, full titles, groups, status menu, undo, keyboard navigation; header ${geometry.headerHeight}px`);
  await page.close();
 }}finally{await browser.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
