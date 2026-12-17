// Fictional header fixtures only; no real CRM requests or record changes.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('playwright');
const root=path.resolve(__dirname,'..'),html=fs.readFileSync(path.join(root,'index.html'),'utf8');
const css=html.match(/<style>([\s\S]*?)<\/style>/)[1];
const header=html.slice(html.indexOf('<div class="topbar">'),html.indexOf('<div class="cloud-login-overlay"'));
async function main(){
 const browser=await chromium.launch({headless:true});fs.mkdirSync(path.join(root,'outputs'),{recursive:true});
 try {for(const mode of ['contacts','engagements'])for(const width of [375,390,430,761,800,1024,1100,1101,1280,1435,1550,1551,1920]){
  const page=await browser.newPage({viewport:{width,height:900}}),errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.route('https://crm.test/**',route=>{
   if(new URL(route.request().url()).pathname==='/icons/connected-n.svg')return route.fulfill({contentType:'image/svg+xml',body:fs.readFileSync(path.join(root,'icons/connected-n.svg'))});
   return route.fulfill({contentType:'text/html; charset=utf-8',body:`<meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style>${header}<main id="searchResult"></main>`});
  });
  await page.goto('https://crm.test/');await page.evaluate(mode=>{
   document.getElementById('referrerTrigger').hidden=false;
   document.getElementById('statShowing').textContent='2104';document.getElementById('statTotal').textContent='2104';document.getElementById('stat3').textContent='85';
   document.getElementById('ghSyncBar').classList.add('cloud-active','synced');document.getElementById('ghSyncLabel').textContent='Cloud synced';
   const review=document.createElement('button');review.className='btn btn-ghost';review.id='textReviewBtn';review.textContent='Review';review.setAttribute('aria-label','Communication Review');
   document.getElementById('ghSyncBar').before(review);
   window.onSearch=()=>{document.getElementById('searchResult').textContent=document.getElementById('searchInput').value;};window.onSearchKey=()=>{};
   window.openImportModal=()=>{window.action='import';};window.exportData=()=>{window.action='export';};window.openSwitchModal=()=>{window.action='switch';};
   window.openSettingsModal=()=>{};window.openAddModal=()=>{};window.switchView=()=>{};
   if(mode==='engagements'){document.getElementById('addBtn').textContent='+ Add Engagement';document.getElementById('searchInput').placeholder='Search engagements...';}
  },mode);
  const geometry=await page.evaluate(()=>{
   const header=document.querySelector('.topbar').getBoundingClientRect(),input=document.getElementById('searchInput').getBoundingClientRect();
   const controls=[...document.querySelectorAll('.logo,.view-tab,.search-wrap,.topbar-stat,.topbar>.btn,.topbar>.settings-btn,.topbar>.gh-sync-bar')].filter(e=>getComputedStyle(e).display!=='none'&&!e.hidden).map(e=>({id:e.id||e.className,rect:e.getBoundingClientRect().toJSON()}));
   return {header:header.toJSON(),input:input.toJSON(),overflow:document.documentElement.scrollWidth>innerWidth,controls};
  });
  assert.equal(geometry.overflow,false,`${mode} ${width}: page overflow`);
  assert.ok(geometry.input.width>=(width<=760?150:260),`${mode} ${width}: search width ${geometry.input.width}`);
  for(const control of geometry.controls)assert.ok(control.rect.right<=width+1&&control.rect.left>=0&&control.rect.bottom<=geometry.header.bottom+1,`${mode} ${width}: clipped ${control.id}`);
  for(let i=0;i<geometry.controls.length;i++)for(let j=i+1;j<geometry.controls.length;j++){
   const a=geometry.controls[i],b=geometry.controls[j];
   assert.ok(!(Math.min(a.rect.right,b.rect.right)-Math.max(a.rect.left,b.rect.left)>1&&Math.min(a.rect.bottom,b.rect.bottom)-Math.max(a.rect.top,b.rect.top)>1),`${mode} ${width}: overlapping ${a.id} / ${b.id}`);
  }
  await page.locator('#searchInput').fill('Michael Todisco');assert.equal(await page.locator('#searchResult').textContent(),'Michael Todisco');
  if(width>760){
   await page.getByRole('button',{name:'Data tools',exact:true}).click();assert.equal(await page.locator('#headerDataMenu').evaluate(e=>e.matches(':popover-open')),true);
   const menu=await page.locator('#headerDataMenu').boundingBox();assert.ok(menu.x>=0&&menu.x+menu.width<=width&&menu.y+menu.height<=900);
   await page.keyboard.press('Escape');assert.equal(await page.locator('#headerDataMenu').evaluate(e=>e.matches(':popover-open')),false);
   await page.getByRole('button',{name:'Data tools',exact:true}).click();await page.getByRole('button',{name:'Import',exact:true}).click();assert.equal(await page.evaluate(()=>window.action),'import');
   assert.equal(await page.locator('#headerDataMenu').evaluate(e=>e.matches(':popover-open')),false);
  }else assert.ok(geometry.header.height<=112);
  if([390,1024,1435,1920].includes(width))await page.screenshot({path:path.join(root,`outputs/header-${mode}-${width}.png`)});
  assert.deepEqual(errors,[]);console.log(`PASS ${mode} ${width}px: search ${Math.round(geometry.input.width)}px; header ${Math.round(geometry.header.height)}px; no clipping or overlap`);
  await page.close();
 }}finally{await browser.close();}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
