const {normalizeEmail,normalizePhone}=require('./text-summaries');
const {createContactPayload}=require('./communication-proposals');
const clean=(value,max)=>String(value||'').replace(/\u0000/g,'').trim().slice(0,max);
const escape=value=>value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');

function newContactInput(value,key) {
  if(!value || typeof value!=='object' || Array.isArray(value))throw Error('Enter the new contact details.');
  if(!/^phone:\+[1-9]\d{7,14}$/.test(key) && !/^email:[^\s@]+@[^\s@]+\.[^\s@]+$/.test(key))throw Error('A valid source phone number or email is required.');
  const name=clean(value.name,200),email=key.startsWith('email:')?normalizeEmail(key.slice(6)):normalizeEmail(value.email);
  const tier=value.tier===undefined?3:Number(value.tier);
  if(!name)throw Error('Contact name is required.');
  if(email && (email.length>320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))throw Error('Enter a valid email address.');
  if(![1,2,3,4].includes(tier))throw Error('Relationship must be 1, 2, 3 or 4.');
  const note=clean(value.note,2000),date=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const data=createContactPayload({name,email,company:clean(value.company,200),position:clean(value.position,200),tier},0);
  return {...data,phone:key.startsWith('phone:')?normalizePhone(key.slice(6)):'',
    notes:note?`${date}: ${escape(note)}`:'',lastContact:'',status:null,followUp:false,followUpDate:'',clientFitTier:null,connectorFitTier:null};
}

async function createSmsContact(sql,{id,key,data}) {
  const phone=data.phone.replace(/\D/g,''),email=data.email;
  // Serialize numeric ID allocation and retry serialization races from other tabs.
  for(let attempt=0;attempt<3;attempt++) {
    try {
      const result=await sql.transaction([
        sql.query("SELECT pg_advisory_xact_lock(hashtextextended('crm-record-id:contact',0))"),
        sql.query(`WITH eligible AS MATERIALIZED (
          SELECT s.id FROM crm_text_summaries s
          WHERE s.id=$1::bigint AND s.status='pending' AND s.conversation_context->>'analysisVersion'='2'
            AND EXISTS(SELECT 1 FROM jsonb_array_elements(s.conversation_context->'members') m WHERE m->>'key'=$2::text)
          FOR UPDATE
        ), confirmed AS MATERIALIZED (
          SELECT r.* FROM crm_sms_participant_matches m JOIN crm_records r
            ON r.record_type='contact' AND r.record_id=m.contact_id
          WHERE m.participant_key=$2::text AND COALESCE(r.payload->>'deleted','false')<>'true'
            AND COALESCE(r.payload->>'archived','false')<>'true' AND EXISTS(SELECT 1 FROM eligible)
        ), candidates AS MATERIALIZED (
          SELECT r.* FROM crm_records r WHERE r.record_type='contact'
            AND COALESCE(r.payload->>'deleted','false')<>'true' AND COALESCE(r.payload->>'archived','false')<>'true'
            AND (lower(trim(r.payload->>'name'))=lower($3::text)
              OR ($4::text<>'' AND CASE WHEN length(regexp_replace(COALESCE(r.payload->>'phone',''),'[^0-9]','','g'))=10
                THEN '1'||regexp_replace(r.payload->>'phone','[^0-9]','','g')
                ELSE regexp_replace(COALESCE(r.payload->>'phone',''),'[^0-9]','','g') END=$4::text)
              OR ($5::text<>'' AND (lower(trim(r.payload->>'email'))=$5::text OR EXISTS(
                SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(r.payload->'emailAliases')='array' THEN r.payload->'emailAliases' ELSE '[]'::jsonb END) alias WHERE lower(trim(alias))=$5::text))))
          LIMIT 10
        ), next_id AS (
          SELECT COALESCE(MAX(record_id::bigint),0)+1 AS value FROM (
            SELECT record_id FROM crm_records WHERE record_type='contact' AND record_id ~ '^[0-9]+$'
            UNION ALL SELECT record_id FROM crm_deleted_records WHERE record_type='contact' AND record_id ~ '^[0-9]+$'
          ) ids
        ), created AS (
          INSERT INTO crm_records(record_type,record_id,payload)
          SELECT 'contact',value::text,jsonb_set($6::jsonb,'{id}',to_jsonb(value)) FROM next_id
          WHERE EXISTS(SELECT 1 FROM eligible) AND NOT EXISTS(SELECT 1 FROM confirmed) AND NOT EXISTS(SELECT 1 FROM candidates)
          RETURNING *
        ), chosen AS (
          SELECT * FROM created UNION ALL SELECT * FROM confirmed
        ), saved AS (
          INSERT INTO crm_sms_participant_matches(participant_key,contact_id)
          SELECT $2::text,record_id FROM chosen ON CONFLICT(participant_key)
          DO UPDATE SET contact_id=EXCLUDED.contact_id,updated_at=NOW() RETURNING contact_id
        ), bound AS (
          UPDATE crm_text_summaries SET contact_id=(SELECT contact_id FROM saved)
          WHERE status='pending' AND conversation_context->>'analysisVersion'='2'
            AND conversation_context->>'participantKey'=$2::text AND EXISTS(SELECT 1 FROM saved)
        ) SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM eligible) THEN 'stale'
          WHEN EXISTS(SELECT 1 FROM created) THEN 'created'
          WHEN EXISTS(SELECT 1 FROM confirmed) THEN 'matched' ELSE 'duplicate_candidates' END AS status,
          (SELECT jsonb_build_object('data',payload,'version',version,'updatedAt',updated_at) FROM chosen LIMIT 1) AS contact,
          (SELECT COALESCE(jsonb_agg(jsonb_build_object('data',payload,'version',version,'updatedAt',updated_at)),'[]'::jsonb) FROM candidates) AS candidates`,
        [id,key,data.name,phone,email,JSON.stringify(data)])
      ],{isolationLevel:'Serializable'});
      return result[1][0];
    } catch(error) {
      if(['40001','23505'].includes(error.code) && attempt<2)continue;
      throw error;
    }
  }
}
function clientContact(row) {
  return {...row.data,_syncVersion:Number(row.version),_syncUpdatedAt:row.updatedAt};
}
module.exports={newContactInput,createSmsContact,clientContact};
