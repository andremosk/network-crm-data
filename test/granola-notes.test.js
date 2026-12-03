const assert = require("node:assert/strict");
const test = require("node:test");

process.env.NETWORK_CRM_AUTOMATION_TOKEN = "test-private-token";

const { matchContact, nameSimilarity, summaryHtml } = require("../lib/granola-notes");
const { createHandler } = require("../api/automation/granola-notes");

const contacts = [
  { id: 1, name: "Chris Villani", company: "Garden Island LLC", email: "" },
  { id: 2, name: "Christopher Villanueva", company: "Other Co", email: "chris@example.com" },
  { id: 3, name: "Mary Smith", company: "Acme Advisory", email: "mary@acme.com" },
  { id: 4, name: "Mary Smith", company: "Different Co", email: "other@example.com" }
];

function responseRecorder() {
  return {
    statusCode: 200,
    body: undefined,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

function validRequest(overrides = {}) {
  return {
    method: "POST",
    headers: { authorization: "Bearer test-private-token" },
    body: {
      meetingId: "meeting-123",
      meetingAt: "2026-07-31T15:00:00Z",
      meetingTitle: "Chris Villani and Andre Moskowitz",
      participant: { name: "Chris Villani", company: "Garden Island LLC" },
      sourceParticipants: [{name:'Chris Villani'}],
      summary: "- Personal context\n- Professional context\n- Memorable phrase\n- Next steps: reconnect",
      ...overrides
    }
  };
}

test("matches an attendee by exact email before approximate names", () => {
  const result = matchContact(contacts, { name: "Chris", email: "chris@example.com" }, "Catch-up");
  assert.equal(result.match.id, 2);
  assert.equal(result.method, "email");
});

test("holds duplicate exact-email records for review", () => {
  const result = matchContact([
    { id: 1, name: "Chris One", email: "shared@example.com" },
    { id: 2, name: "Chris Two", email: "shared@example.com" }
  ], { name: "Chris", email: "shared@example.com" }, "Catch-up");
  assert.equal(result.match, null);
  assert.equal(result.candidates.length, 2);
});

test('a matching email cannot override conflicting full surnames',()=>{
  const result=matchContact([{id:1,name:'Eric Goodstein',email:'eric@example.invalid'},{id:2,name:'Eric Miller',email:'miller@example.invalid'}],
    {name:'Eric Miller',email:'eric@example.invalid'},'North Star - Eric');
  assert.equal(result.match,null);
});

test('guessed CRM identity is held when Granola only supplies Eric or the note creator',async()=>{
  let held=false,writes=0;
  const handler=createHandler({getSql:()=>({}),ensureSchema:async()=>{},findImport:async()=>null,
    loadContacts:async()=>[{id:1,name:'Eric Goodstein',email:'eric@example.invalid'}],
    recordReview:async()=>{held=true;},importNote:async()=>{writes++;}});
  const response=responseRecorder();
  await handler(validRequest({meetingTitle:'north star - zoom chat with eric',
    participant:{name:'Eric Goodstein',email:'eric@example.invalid'},
    sourceParticipants:[{name:'Andre Moskowitz',email:'andre@example.invalid'}]}),response);
  assert.equal(response.statusCode,202);assert.equal(response.body.reason,'missing_source_participant_evidence');
  assert.equal(held,true);assert.equal(writes,0);
});

test('automatic email imports require an email present in source attendees, not copied from CRM',async()=>{
  for(const sourceParticipants of [[],[{name:'Chris Villani'}],[{name:'Chris Villani',email:'other@example.invalid'}]]){
    const handler=createHandler({getSql:()=>({}),ensureSchema:async()=>{},findImport:async()=>null,
      loadContacts:async()=>contacts,recordReview:async()=>{},importNote:async()=>{throw Error('Must not write');}});
    const response=responseRecorder();
    await handler(validRequest({participant:{name:'Christopher Villanueva',email:'chris@example.com'},sourceParticipants}),response);
    assert.equal(response.statusCode,202);
  }
});

test('an email explicitly present in attendee metadata can import',async()=>{
  let writes=0;
  const handler=createHandler({getSql:()=>({}),ensureSchema:async()=>{},findImport:async()=>null,
    loadContacts:async()=>contacts,recordReview:async()=>{throw Error('Unexpected review');},importNote:async()=>{writes++;return true;}});
  const response=responseRecorder();
  await handler(validRequest({participant:{name:'Christopher Villanueva',email:'chris@example.com'},
    sourceParticipants:[{name:'Christopher Villanueva',email:'chris@example.com'}]}),response);
  assert.equal(response.statusCode,200);assert.equal(writes,1);
});

test('Granola source evidence and note are persisted together in isolated SQL', {skip:process.env.CRM_SQL_INTEGRATION!=='1'},async()=>{
  const {getSql}=require('../lib/crm-db'),db=getSql(),plan=[];
  const fake=async(strings,...values)=>{
    const text=strings.reduce((s,part,i)=>s+(i?'$'+i:'')+part,'');
    plan.push({text,values});return text.includes('updated_contact')?[{record_id:'1'}]:[];
  };
  const handler=createHandler({getSql:()=>fake,ensureSchema:async()=>{},findImport:async()=>null,loadContacts:async()=>contacts});
  const response=responseRecorder();await handler(validRequest(),response);assert.equal(response.body.status,'imported');
  const results=await db.transaction([
    db.query('CREATE TEMP TABLE crm_records(record_type text,record_id text,payload jsonb,version bigint DEFAULT 1,updated_at timestamptz DEFAULT NOW()) ON COMMIT DROP'),
    db.query('CREATE TEMP TABLE crm_granola_note_imports(source_key text PRIMARY KEY,meeting_id text,contact_id text,participant_label text,meeting_at timestamptz,summary text,status text,match_method text,match_score int,source_context jsonb,updated_at timestamptz DEFAULT NOW()) ON COMMIT DROP'),
    db.query("INSERT INTO crm_records(record_type,record_id,payload) VALUES('contact','1',$1::jsonb)",[JSON.stringify(contacts[0])]),
    ...plan.map(q=>db.query(q.text,q.values)),
    db.query('SELECT source_context,contact_id FROM crm_granola_note_imports'),
    db.query("SELECT payload->>'notes' AS notes FROM crm_records WHERE record_id='1'")
  ]);
  assert.equal(results.at(-2)[0].contact_id,'1');
  assert.deepEqual(results.at(-2)[0].source_context.sourceParticipants,[{name:'Chris Villani',email:''}]);
  assert.match(results.at(-1)[0].notes,/Granola meeting/);
});

test("matches a contact without email by a unique full name", () => {
  const result = matchContact(contacts, { name: "Chris Villani" }, "Chris Villani and Andre");
  assert.equal(result.match.id, 1);
  assert.ok(result.score >= 84);
});

test("does not accept first-name-only or ambiguous full-name matches", () => {
  assert.equal(nameSimilarity("Chris Villani", "Chris"), 0);
  const result = matchContact(contacts, { name: "Mary Smith" }, "Mary and Andre");
  assert.equal(result.match, null);
  assert.equal(result.candidates.length, 2);
});

test("formats recipe bullets as safe CRM note HTML", () => {
  const html = summaryHtml("- Knows <Andre>\n- Next steps: follow up");
  assert.equal(html, "• Knows &lt;Andre&gt;<br>• Next steps: follow up");
});

test("rejects unauthenticated Granola note imports before database access", async () => {
  const handler = createHandler({ getSql() { throw new Error("database should not be reached"); } });
  const response = responseRecorder();
  await handler({ ...validRequest(), headers: {} }, response);
  assert.equal(response.statusCode, 401);
});

test("imports a recipe summary for a confident approximate match", async () => {
  let imported;
  const handler = createHandler({
    getSql: () => ({}),
    ensureSchema: async () => {},
    findImport: async () => null,
    loadContacts: async () => contacts,
    recordReview: async () => { throw new Error("should not require review"); },
    importNote: async (_sql, input, _key, result) => {
      imported = { input, result };
      return true;
    }
  });
  const response = responseRecorder();
  await handler(validRequest(), response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.status, "imported");
  assert.equal(response.body.contactId, "1");
  assert.equal(imported.input.summary.includes("Next steps"), true);
});

test("holds uncertain matches for review without modifying a contact", async () => {
  let review;
  const handler = createHandler({
    getSql: () => ({}),
    ensureSchema: async () => {},
    findImport: async () => null,
    loadContacts: async () => contacts,
    recordReview: async (_sql, input, _key, result) => { review = { input, result }; },
    importNote: async () => { throw new Error("should not import"); }
  });
  const response = responseRecorder();
  await handler(validRequest({
    meetingTitle: "Mary and Andre",
    participant: { name: "Mary Smith" }
  }), response);
  assert.equal(response.statusCode, 202);
  assert.equal(response.body.status, "review_required");
  assert.equal(review.result.match, null);
});

test("returns duplicate without importing the same meeting twice", async () => {
  const handler = createHandler({
    getSql: () => ({}),
    ensureSchema: async () => {},
    findImport: async () => ({ status: "imported", contact_id: "1" }),
    loadContacts: async () => { throw new Error("should not load contacts"); }
  });
  const response = responseRecorder();
  await handler(validRequest(), response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.status, "duplicate");
});
