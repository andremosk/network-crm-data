const MONTHLY_MICROS = 5000000;
const DAILY_EMAILS = 500;
// Reserve the maximum supported short-context Haiku 5.5 request before sending.
const RESERVE_MICROS = 11500; // 100k input + 3k output, including thinking.
function periods(now = new Date()) {
  const day = new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
  return {day,month:day.slice(0,7)};
}
async function ensureSchema(sql) {
  await sql`CREATE TABLE IF NOT EXISTS crm_email_review_budget (
    mailbox TEXT NOT NULL, month TEXT NOT NULL, used_micros BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY(mailbox,month))`;
  await sql`CREATE TABLE IF NOT EXISTS crm_email_review_days (
    mailbox TEXT NOT NULL, day TEXT NOT NULL, new_emails INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(mailbox,day))`;
  await sql`CREATE TABLE IF NOT EXISTS crm_email_review_attempts (
    mailbox TEXT NOT NULL, message_id TEXT NOT NULL, attempts INTEGER NOT NULL,
    lease_until TIMESTAMPTZ NOT NULL, reservation_id TEXT NOT NULL,
    month TEXT NOT NULL, reserved_micros BIGINT NOT NULL, settled BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY(mailbox,message_id))`;
}
async function claim(sql, mailbox, id, now, priorFailures = 0) {
  const {day,month}=periods(now), reservationId=require('node:crypto').randomUUID();
  // The month lock serializes both counters and claims across manual/scheduled runs.
  const rows=await sql.transaction([
    sql.query('INSERT INTO crm_email_review_budget(mailbox,month) VALUES($1,$2) ON CONFLICT DO NOTHING',[mailbox,month]),
    sql.query('INSERT INTO crm_email_review_days(mailbox,day) VALUES($1,$2) ON CONFLICT DO NOTHING',[mailbox,day]),
    sql.query('SELECT mailbox FROM crm_email_review_budget WHERE mailbox=$1 AND month=$2 FOR UPDATE',[mailbox,month]),
    sql.query(`WITH claimed AS (
      INSERT INTO crm_email_review_attempts AS previous
        (mailbox,message_id,attempts,lease_until,reservation_id,month,reserved_micros,settled)
      SELECT $1,$2,$5::int+1,NOW()+INTERVAL '2 minutes',$6,$3,$7::bigint,FALSE
      WHERE $5::int < 2
        AND (SELECT used_micros FROM crm_email_review_budget WHERE mailbox=$1 AND month=$3)+$7::bigint <= $8::bigint
        AND (EXISTS(SELECT 1 FROM crm_email_review_attempts WHERE mailbox=$1 AND message_id=$2)
          OR $5::int>0 OR (SELECT new_emails FROM crm_email_review_days WHERE mailbox=$1 AND day=$4)<$9::int)
      ON CONFLICT(mailbox,message_id) DO UPDATE SET attempts=previous.attempts+1,
        lease_until=EXCLUDED.lease_until,reservation_id=EXCLUDED.reservation_id,
        month=EXCLUDED.month,reserved_micros=EXCLUDED.reserved_micros,settled=FALSE
      WHERE previous.attempts<2 AND previous.lease_until<=NOW()
      RETURNING attempts
    ), charge AS (
      UPDATE crm_email_review_budget SET used_micros=used_micros+$7::bigint
      WHERE mailbox=$1 AND month=$3 AND EXISTS(SELECT 1 FROM claimed) RETURNING used_micros
    ), daily AS (
      UPDATE crm_email_review_days SET new_emails=new_emails+1
      WHERE mailbox=$1 AND day=$4 AND $5::int=0 AND EXISTS(SELECT 1 FROM claimed WHERE attempts=1)
    ) SELECT EXISTS(SELECT 1 FROM claimed) AS allowed,
      CASE WHEN EXISTS(SELECT 1 FROM claimed) THEN NULL
        WHEN $5::int>=2 OR EXISTS(SELECT 1 FROM crm_email_review_attempts WHERE mailbox=$1 AND message_id=$2 AND attempts>=2 AND lease_until<=NOW()) THEN 'retry_limit'
        WHEN EXISTS(SELECT 1 FROM crm_email_review_attempts WHERE mailbox=$1 AND message_id=$2 AND lease_until>NOW()) THEN 'busy'
        WHEN (SELECT used_micros FROM crm_email_review_budget WHERE mailbox=$1 AND month=$3)+$7::bigint>$8::bigint THEN 'monthly_budget'
        ELSE 'daily_limit' END AS reason`,[mailbox,id,month,day,Math.max(0,Number(priorFailures)||0),reservationId,RESERVE_MICROS,MONTHLY_MICROS,DAILY_EMAILS])
  ]);
  return {...rows[3][0],reservationId,month};
}
function usageMicros(usage) {
  if(usage?.rejected)return 0;
  if(!usage || !Number.isFinite(usage.input_tokens) || !Number.isFinite(usage.output_tokens))return RESERVE_MICROS;
  // Cache creation charged conservatively at the one-hour rate; never undercount.
  return Math.min(RESERVE_MICROS,Math.ceil(usage.input_tokens*.1+usage.output_tokens*.5
    +(Number(usage.cache_creation_input_tokens)||0)*.2+(Number(usage.cache_read_input_tokens)||0)*.01));
}
async function settle(sql,mailbox,id,reservation,usage) {
  const used=usageMicros(usage);
  await sql`WITH released AS (
    UPDATE crm_email_review_attempts SET settled=TRUE,lease_until=NOW()
    WHERE mailbox=${mailbox} AND message_id=${id} AND reservation_id=${reservation.reservationId} AND NOT settled
    RETURNING month,reserved_micros
  ) UPDATE crm_email_review_budget b SET used_micros=GREATEST(0,b.used_micros-r.reserved_micros+${used}::bigint)
    FROM released r WHERE b.mailbox=${mailbox} AND b.month=r.month`;
}
async function status(sql,mailbox,now=new Date()) {
  const {day,month}=periods(now);
  const rows=await sql`SELECT
    COALESCE((SELECT used_micros FROM crm_email_review_budget WHERE mailbox=${mailbox} AND month=${month}),0)::bigint AS used,
    COALESCE((SELECT new_emails FROM crm_email_review_days WHERE mailbox=${mailbox} AND day=${day}),0)::int AS daily,
    (SELECT COUNT(*) FROM crm_gmail_review_retries WHERE mailbox_email=${mailbox} AND attempts>=2)::int AS exhausted,
    (SELECT COALESCE(json_agg(message_id),'[]'::json) FROM
      (SELECT message_id FROM crm_gmail_review_retries WHERE mailbox_email=${mailbox} AND attempts>=2 ORDER BY next_attempt_at LIMIT 25) held) AS held`;
  const row=rows[0];
  return {monthly_limit_usd:5,monthly_used_usd:Number(row.used)/1000000,daily_limit:DAILY_EMAILS,
    new_emails_today:Number(row.daily),retry_exhausted:Number(row.exhausted),
    budget_warning:Number(row.used)>=MONTHLY_MICROS*.8,held_messages:row.held || [],month,day};
}
module.exports={ensureSchema,claim,settle,status,periods,usageMicros,RESERVE_MICROS};
