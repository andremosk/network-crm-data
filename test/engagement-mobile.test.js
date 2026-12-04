const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const core=require('../engagement-core');
test('engagement list rows retain semantic mobile regions, keyboard actions and safe wrapping without mutating data',()=>{
 const items=[{id:1,isGroup:true,title:'Library Teaching Work',status:'lead'},
   {id:2,groupId:'1',title:'A long library workshop <not markup>',organization:'Community Library',status:'decision_pending',nextMilestoneDate:'2020-11-16'}].map(core.withDefaults);
 const original=JSON.stringify(items),elements=new Map(),styles=[];
 const el=id=>{if(!elements.has(id))elements.set(id,{value:'',innerHTML:''});return elements.get(id);};
 const context={window:{EngagementCore:core},document:{createElement:()=>({}),head:{appendChild:s=>styles.push(s.textContent)},getElementById:el},
   engagements:items,selectedEngagementId:null,esc:v=>String(v).replace(/</g,'&lt;').replace(/>/g,'&gt;'),fmtDate:String};
 vm.runInNewContext(fs.readFileSync('engagements.js','utf8'),context);Object.assign(context,context.window);context.renderEngagements();
 const html=el('engagementsView').innerHTML;
 for(const name of ['title','org','status','milestone','date'])assert.match(html,new RegExp('eng-row-'+name));
 assert.match(html,/eng-list-child/);assert.match(html,/eng-title-action/);assert.match(html,/&lt;not markup&gt;/);
 assert.match(html,/eng-row-date overdue/);assert.equal(JSON.stringify(items),original);
 assert.match(styles[0],/height:auto;flex-shrink:0/);
 assert.match(styles[0],/grid-template-areas:'title title'/);
 assert.match(styles[0],/\.eng-status-undo \{ position:fixed/);
});
