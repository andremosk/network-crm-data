const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const auth = require('../lib/crm-auth');
const handler = require('../api/crm/session');
process.env.NETWORK_CRM_AUTOMATION_TOKEN = 'fictional-test-secret';
const DAY = 86400;
const cookieHeader = cookie => ({cookie:cookie.split(';')[0]});
const response = () => ({headers:{},setHeader(k,v){this.headers[k]=v;},status(code){this.code=code;return this;},json(body){this.body=body;return this;}});

test('remembered sessions last a year, standard/legacy sessions stay 30 days', () => {
  for (const remember of [false,true]) {
    const cookie = auth.createSessionCookie(remember);
    assert.match(cookie,new RegExp(`Max-Age=${(remember?365:30)*DAY}(?:;|$)`));
    assert.match(cookie,/HttpOnly; Secure; SameSite=Strict/);
    assert.deepEqual(auth.getSession({headers:cookieHeader(cookie)}),{rememberDevice:remember});
  }
  assert.match(auth.createSessionCookie('true'),/Max-Age=2592000$/);
});

test('remember preference cannot be forged and expiry, logout and key rotation revoke access', () => {
  const standard = auth.createSessionCookie().split(';')[0];
  const remembered = auth.createSessionCookie(true).split(';')[0];
  assert.equal(auth.hasValidSession({headers:{cookie:standard.replace('.', '.remember.')}}),false);
  assert.equal(auth.hasValidSession({headers:{cookie:remembered.replace('.remember','')}}),false);
  assert.equal(auth.hasValidSession({headers:{cookie:remembered+'.extra'}}),false);
  assert.equal(auth.hasValidSession({headers:cookieHeader(auth.clearSessionCookie())}),false);
  const now = Date.now;
  try {
    Date.now = () => now() + 366*DAY*1000;
    assert.equal(auth.hasValidSession({headers:{cookie:remembered}}),false);
  } finally {Date.now=now;}
  process.env.NETWORK_CRM_AUTOMATION_TOKEN = 'rotated-fictional-secret';
  try {assert.equal(auth.hasValidSession({headers:{cookie:remembered}}),false);}
  finally {process.env.NETWORK_CRM_AUTOMATION_TOKEN='fictional-test-secret';}
});

test('login opt-in and authenticated settings update issue bounded, noncached cookies', async () => {
  for (const rememberDevice of [false,true]) {
    const res=response();
    await handler({method:'POST',body:{token:'fictional-test-secret',rememberDevice}},res);
    assert.equal(res.code,200);
    assert.equal(res.body.rememberDevice,rememberDevice);
    assert.equal(res.headers['Cache-Control'],'private, no-store');
    const read=response();
    await handler({method:'GET',headers:cookieHeader(res.headers['Set-Cookie'])},read);
    assert.deepEqual(read.body,{authenticated:true,rememberDevice});
  }
  const res=response();
  await handler({method:'PATCH',headers:cookieHeader(auth.createSessionCookie()),body:{rememberDevice:true}},res);
  assert.equal(res.code,200);
  const shorter=response();
  await handler({method:'PATCH',headers:cookieHeader(res.headers['Set-Cookie']),body:{rememberDevice:false}},shorter);
  assert.match(shorter.headers['Set-Cookie'],/Max-Age=2592000$/);
  const logout=response();
  await handler({method:'DELETE'},logout);
  assert.match(logout.headers['Set-Cookie'],/Max-Age=0$/);
});

test('no invalid or unauthenticated request can lengthen a session', async () => {
  for (const request of [
    {method:'PATCH',body:{rememberDevice:true}},
    {method:'POST',body:{token:'wrong',rememberDevice:true}},
    {method:'POST',body:{token:'fictional-test-secret',rememberDevice:'true'}},
    {method:'PATCH',headers:cookieHeader(auth.createSessionCookie()),body:{}},
    {method:'POST',body:'invalid json'}
  ]) {
    const res=response();await handler(request,res);
    assert.ok([400,401].includes(res.code));assert.equal(res.headers['Set-Cookie'],undefined);
  }
});

test('browser sends the checked preference and reverts failed settings changes', async () => {
  const elements={cloudRememberDevice:{checked:false,disabled:true},cloudRememberStatus:{textContent:''},
    cloudLoginRemember:{checked:true},cloudLoginToken:{value:'test-input',focus(){}},cloudLoginBtn:{},cloudLoginError:{},cloudLoginOverlay:{style:{}}};
  const calls=[];
  let fail=false;
  const context={window:{},document:{getElementById:id=>elements[id]},localStorage:{getItem:()=>null},setTimeout(){},console,
    fetch:async(url,options={})=>{
      calls.push({url,...options});
      if(!options.method)return {status:401};
      const data=JSON.parse(options.body);
      return {ok:!fail,status:fail?500:200,json:async()=>fail?{error:{message:'Try again'}}:{rememberDevice:data.rememberDevice}};
    },cloudSyncTimer:1};
  vm.runInNewContext(fs.readFileSync('cloud-sync.js','utf8'),context);
  await context.window.signInToCloud();
  assert.equal(JSON.parse(calls.find(c=>c.method==='POST').body).rememberDevice,true);
  assert.equal(elements.cloudLoginToken.value,'');
  const checkbox=elements.cloudRememberDevice;
  assert.equal(checkbox.checked,true);assert.equal(checkbox.disabled,false);
  checkbox.checked=false;
  await context.window.setRememberDevice(checkbox);
  assert.equal(JSON.parse(calls.find(c=>c.method==='PATCH').body).rememberDevice,false);
  checkbox.checked=true;fail=true;
  await context.window.setRememberDevice(checkbox);
  assert.equal(checkbox.checked,false);assert.equal(checkbox.disabled,false);
  assert.equal(elements.cloudRememberStatus.textContent,'Try again');
});
