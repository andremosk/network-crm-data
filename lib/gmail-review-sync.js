const { calendarComment, cleanText, normalizeEmail, sourceHash } = require("./communication-proposals");
const { REVIEW_VERSION, assessEmail, buildProposals } = require('./business-email-review');
const retries = require('./gmail-review-retries');
const reviewLimits = require('./email-review-limits');
const {findContactByEmail} = require('./profile-updates');

const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";
const DEFAULT_LOOKBACK_DAYS = 14;
const DEFAULT_REVIEW_BATCH_SIZE = 25;
const DEFAULT_ENRICHMENT_BATCH_SIZE = 20;

function gmailMailbox(env = process.env) {
  return normalizeEmail(env.NETWORK_CRM_GMAIL_MAILBOX);
}

function normalizeName(value) {
  return cleanText(value, 200).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function decodeBase64Url(value) {
  if (!value) return "";
  return Buffer.from(String(value).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

function headerMap(headers = []) {
  return headers.reduce((result, header) => {
    result[String(header?.name || "").toLowerCase()] = String(header?.value || "");
    return result;
  }, {});
}

function addressList(value) {
  return String(value || "").split(",").map((part) => {
    const match = part.match(/^(?:\s*([^<]*)<)?\s*([^<>\s,]+@[^<>\s,]+)\s*>?\s*$/);
    if (!match) return null;
    return { name: cleanText(match[1] || "", 160).replace(/^['\"]|['\"]$/g, ""), email: normalizeEmail(match[2]) };
  }).filter(Boolean);
}

function textBody(part, { includeQuoted = false } = {}) {
  const plain = bodyOfType(part, 'text/plain');
  if (plain.trim()) return plain;
  let html = bodyOfType(part, 'text/html').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  if (!includeQuoted) html = html.replace(/<blockquote\b[^>]*>[\s\S]*?<\/blockquote\s*>/gi, '');
  return html
    .replace(/<br\s*\/?\s*>|<\/(?:p|div|li|tr|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (all, code) => {
      const value = code[0].toLowerCase() === 'x' ? parseInt(code.slice(1), 16) : Number(code);
      return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : '';
    })
    .replace(/&(nbsp|amp|quot|apos|lt|gt|rsquo|lsquo|rdquo|ldquo);/gi, (_, name) => ({
      nbsp: ' ', amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"'
    })[name.toLowerCase()]).trim();
}

function bodyOfType(part, type) {
  if (!part) return "";
  if (part.filename) return '';
  if (part.mimeType === type && part.body?.data) return decodeBase64Url(part.body.data);
  for (const child of part.parts || []) {
    const text = bodyOfType(child, type);
    if (text) return text;
  }
  return "";
}

function isAutomatedGmail(headers) {
  const precedence = String(headers.precedence || "").toLowerCase();
  const submitted = String(headers["auto-submitted"] || "").toLowerCase();
  return Boolean(headers["list-id"]) || /bulk|list|junk/.test(precedence) || (submitted && submitted !== "no");
}

function normalizedInboundMessage(message, mailbox, aliases = []) {
  const headers = headerMap(message?.payload?.headers);
  const sender = addressList(headers.from)[0];
  const recipients = [...addressList(headers.to), ...addressList(headers.cc)];
  const own = new Set([mailbox, ...aliases].map(normalizeEmail));
  if (!sender || own.has(sender.email) || /^(no[-_.]?reply|notifications?|mailer-daemon)@/i.test(sender.email) || !recipients.some(person => own.has(person.email))) return null;
  const body = textBody(message.payload);
  // A calendar wrapper may be automated while its quoted attendee comment is personal.
  const personalCalendarReply = calendarComment(headers.subject, body)
    && !headers['list-id'] && !/bulk|list|junk/i.test(headers.precedence || '')
    && !/^(no[-_.]?reply|notifications?|mailer-daemon)@/i.test(sender.email);
  if (isAutomatedGmail(headers) && !personalCalendarReply) return null;
  const receivedAt = new Date(Number(message.internalDate || 0));
  if (Number.isNaN(receivedAt.getTime()) || !message.id) return null;
  return {
    direction: "inbound",
    sourceMessageId: String(message.id),
    receivedAt: receivedAt.toISOString(),
    sender,
    recipients,
    subject: headers.subject || "",
    profileText: personalCalendarReply ? '' : String(body).split(/(?:^|\n)\s*(?:On .{1,300}wrote:|>|-+\s*forwarded message\s*-+|from:\s+.*\n(?:date|sent):)/i)[0].slice(0,12000),
    bodyText: String(personalCalendarReply ? calendarComment(headers.subject, body) : body)
      .split(/(?:^|\n)\s*(?:On .{1,300}wrote:|>|-+\s*forwarded message\s*-+|from:\s+.*\n(?:date|sent):|--\s*\n)/i)[0].slice(0, 12000),
    requireKnownContact: true
  };
}

async function getGmailAccessToken(env = process.env, fetchImpl = fetch) {
  const clientId = env.GOOGLE_GMAIL_CLIENT_ID;
  const clientSecret = env.GOOGLE_GMAIL_CLIENT_SECRET;
  const refreshToken = env.GOOGLE_GMAIL_REFRESH_TOKEN;
  if (!clientId || !clientSecret || !refreshToken) return null;
  const response = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" })
  });
  const data = await response.json();
  if (!response.ok || !data.access_token) throw new Error(data.error_description || "Could not connect to Gmail.");
  return data.access_token;
}

function dateQuery(value) {
  const date = new Date(value);
  return `${date.getUTCFullYear()}/${String(date.getUTCMonth() + 1).padStart(2, "0")}/${String(date.getUTCDate()).padStart(2, "0")}`;
}

async function gmailRequest(accessToken, path, fetchImpl = fetch, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetchImpl(`${GMAIL_API}${path}`, { headers: { Authorization: `Bearer ${accessToken}` } });
    const data = await response.json();
    if (response.ok) return data;
    const limited = response.status === 429 || (response.status === 403
      && data.error?.errors?.some(error => /^(userRateLimitExceeded|rateLimitExceeded)$/.test(error.reason)));
    if (limited && attempt < 2) {
      const retryAfter = Number(response.headers?.get?.('retry-after'));
      await wait(Math.min(10000, Math.max(1000 * 2 ** attempt, (retryAfter || 0) * 1000)));
      continue;
    }
    throw new Error(data.error?.message || "Gmail request failed.");
  }
}

async function loadSyncState(sql, mailbox) {
  const rows = await sql`SELECT last_successful_at, next_page_token, window_since, window_until, review_version FROM crm_gmail_review_sync_state WHERE mailbox_email = ${mailbox}`;
  return rows[0] || null;
}

async function saveSyncState(sql, mailbox, completedAt, progress = {}) {
  await sql`
    INSERT INTO crm_gmail_review_sync_state (mailbox_email, last_successful_at, last_run_at, next_page_token, window_since, window_until, review_version)
    VALUES (${mailbox}, ${completedAt}, NOW(), ${progress.nextPageToken || null}, ${progress.since || null}, ${progress.until || null}, ${REVIEW_VERSION})
    ON CONFLICT (mailbox_email) DO UPDATE
    SET last_successful_at = EXCLUDED.last_successful_at, last_run_at = EXCLUDED.last_run_at,
        next_page_token = EXCLUDED.next_page_token, window_since = EXCLUDED.window_since,
        window_until = EXCLUDED.window_until, review_version = EXCLUDED.review_version, updated_at = NOW()
  `;
}

async function findUniqueContactByName(sql, name, requireMissingEmail = true) {
  const target = normalizeName(name);
  if (!target || target.split(" ").length < 2) return null;
  const rows = await sql`
    SELECT record_id, payload FROM crm_records
    WHERE record_type = 'contact'
      AND COALESCE((payload->>'deleted')::boolean, false) = false
      AND COALESCE((payload->>'archived')::boolean, false) = false
      AND TRIM(regexp_replace(LOWER(COALESCE(NULLIF(payload->>'name', ''),
        concat_ws(' ', payload->>'firstName', payload->>'lastName'))), '[^a-z0-9]+', ' ', 'g')) = ${target}
      AND (${!requireMissingEmail} OR COALESCE(payload->>'email', '') = '')
    LIMIT 2
  `;
  const matches = rows.filter((row) => {
    const contactName = row.payload.name || [row.payload.firstName, row.payload.lastName].filter(Boolean).join(" ");
    return normalizeName(contactName) === target && (!requireMissingEmail || !normalizeEmail(row.payload.email));
  });
  return matches.length === 1 ? { id: matches[0].record_id, ...matches[0].payload } : null;
}

async function insertProposal(sql, proposal) {
  const rows = await sql`
    INSERT INTO crm_communication_proposals (
      source, source_message_id, source_hash, recipient_email, occurred_at,
      proposal_type, matched_contact_id, evidence, proposed
    ) VALUES (
      ${proposal.source}, ${proposal.sourceMessageId}, ${proposal.sourceHash}, ${proposal.recipientEmail}, ${proposal.occurredAt},
      ${proposal.proposalType}, ${proposal.matchedContactId}, ${proposal.evidence}, ${JSON.stringify(proposal.proposed)}::jsonb
    ) ON CONFLICT (source_hash) DO NOTHING RETURNING id
  `;
  return rows.length ? "created" : "duplicate";
}

async function hasPendingEmailEnrichment(sql, contactId, email) {
  const rows = await sql`
    SELECT id FROM crm_communication_proposals
    WHERE source = 'email'
      AND proposal_type = 'update_contact'
      AND status = 'pending'
      AND matched_contact_id = ${String(contactId)}
      AND LOWER(COALESCE(proposed->>'email', '')) = ${normalizeEmail(email)}
    LIMIT 1
  `;
  return rows.length > 0;
}

function enrichmentCandidate(message, mailbox) {
  const headers = headerMap(message?.payload?.headers);
  if (isAutomatedGmail(headers)) return null;
  const sender = addressList(headers.from)[0];
  const recipients = [...addressList(headers.to), ...addressList(headers.cc)];
  if (!sender || !message?.id) return null;
  const counterparties = sender.email === mailbox
    ? recipients.filter((recipient) => recipient.email !== mailbox)
    : recipients.length === 1 && recipients[0].email === mailbox ? [sender] : [];
  if (counterparties.length !== 1 || !counterparties[0].name) return null;
  const occurredAt = new Date(Number(message.internalDate || 0));
  if (Number.isNaN(occurredAt.getTime())) return null;
  return { person: counterparties[0], subject: cleanText(headers.subject, 300), occurredAt: occurredAt.toISOString(), messageId: String(message.id) };
}

async function loadEnrichmentState(sql, mailbox) {
  const rows = await sql`SELECT next_page_token, completed FROM crm_gmail_email_enrichment_state WHERE mailbox_email = ${mailbox}`;
  return rows[0] || null;
}

async function saveEnrichmentState(sql, mailbox, pageToken, completed) {
  await sql`
    INSERT INTO crm_gmail_email_enrichment_state (mailbox_email, next_page_token, completed, last_run_at)
    VALUES (${mailbox}, ${pageToken || null}, ${completed}, NOW())
    ON CONFLICT (mailbox_email) DO UPDATE
    SET next_page_token = EXCLUDED.next_page_token, completed = EXCLUDED.completed, last_run_at = NOW(), updated_at = NOW()
  `;
}

function mailboxAliases(mailbox, env) {
  const configured = String(env.NETWORK_CRM_GMAIL_ALIASES || '').split(',').map(normalizeEmail).filter(Boolean);
  if (['andre.moskowitz@gmail.com', 'andre@andremosk.com'].includes(mailbox)) configured.push('andre.moskowitz@gmail.com', 'andre@andremosk.com');
  return [...new Set(configured)];
}

async function alreadyReviewed(sql, messageId) {
  const rows = await sql`SELECT 1 FROM crm_email_review_receipts WHERE message_id = ${messageId} AND review_version >= ${REVIEW_VERSION}
    UNION ALL SELECT 1 FROM crm_communication_proposals WHERE source = 'email' AND source_message_id = ${messageId} LIMIT 1`;
  return rows.length > 0;
}

async function reviewedIds(sql, ids) {
  if (!ids.length) return new Set();
  const rows = await sql`SELECT message_id AS id FROM crm_email_review_receipts
    WHERE message_id = ANY(${ids}::text[]) AND review_version >= ${REVIEW_VERSION}
    UNION SELECT source_message_id AS id FROM crm_communication_proposals
    WHERE source = 'email' AND source_message_id = ANY(${ids}::text[])`;
  return new Set(rows.map(row => row.id));
}

async function saveExclusions(sql, ids) {
  if (!ids.length) return;
  await sql`INSERT INTO crm_email_review_receipts (message_id, review_version, disposition)
    SELECT id, ${REVIEW_VERSION}, 'excluded' FROM unnest(${ids}::text[]) AS id
    ON CONFLICT (message_id) DO UPDATE SET review_version = EXCLUDED.review_version,
      disposition = EXCLUDED.disposition, reviewed_at = NOW()
      WHERE crm_email_review_receipts.review_version < EXCLUDED.review_version`;
}

async function loadEngagementContext(sql) {
  return sql`SELECT record_id AS id, payload->>'title' AS title, payload->>'organization' AS organization,
      payload->>'status' AS status, payload->'contactIds' AS "contactIds"
    FROM crm_records WHERE record_type = 'engagement'
      AND COALESCE(payload->>'deleted', 'false') <> 'true' AND COALESCE(payload->>'archived', 'false') <> 'true'
      AND COALESCE(payload->>'status', '') NOT IN ('closed', 'lost', 'completed') AND COALESCE(payload->>'isGroup', 'false') <> 'true'
    ORDER BY updated_at DESC LIMIT 150`;
}

async function saveBusinessReview(sql, messageId, proposals) {
  // Receipt and every child proposal commit together; racing schedulers cannot split a bundle.
  const rows = await sql`WITH claim AS (
    INSERT INTO crm_email_review_receipts (message_id, review_version, disposition)
    VALUES (${messageId}, ${REVIEW_VERSION}, ${proposals.length ? 'proposed' : 'excluded'})
    ON CONFLICT (message_id) DO UPDATE SET review_version = EXCLUDED.review_version,
      disposition = EXCLUDED.disposition, reviewed_at = NOW()
      WHERE crm_email_review_receipts.review_version < EXCLUDED.review_version
    RETURNING message_id
  ), inserted AS (
    INSERT INTO crm_communication_proposals (source, source_message_id, source_hash, recipient_email,
      occurred_at, proposal_type, matched_contact_id, evidence, proposed, review_context)
    SELECT p.source, p."sourceMessageId", p."sourceHash", p."recipientEmail", p."occurredAt"::timestamptz,
      p."proposalType", p."matchedContactId", p.evidence, p.proposed, p."reviewContext"
    FROM claim CROSS JOIN jsonb_to_recordset(${JSON.stringify(proposals)}::jsonb) AS p(
      source text, "sourceMessageId" text, "sourceHash" text, "recipientEmail" text, "occurredAt" text,
      "proposalType" text, "matchedContactId" text, evidence text, proposed jsonb, "reviewContext" jsonb)
    WHERE NOT (p.proposed ? 'profileUpdate') OR NOT EXISTS (
      SELECT 1 FROM crm_communication_proposals previous WHERE previous.matched_contact_id=p."matchedContactId"
        AND previous.status='ignored' AND previous.proposed->'profileUpdate'->'values'=p.proposed->'profileUpdate'->'values'
        AND previous.proposed->'profileUpdate'->'expected'=p.proposed->'profileUpdate'->'expected'
    )
    ON CONFLICT DO NOTHING RETURNING id
  ) SELECT (SELECT COUNT(*) FROM claim)::int AS claimed, (SELECT COUNT(*) FROM inserted)::int AS inserted`;
  return rows[0] || { claimed: 0, inserted: 0 };
}

async function runGmailReviewSync({ sql, env = process.env, fetchImpl = fetch, now = new Date(), dependencies = {}, catchUp = false }) {
  const started = Date.now();
  const limits = dependencies.limits || reviewLimits;
  await limits.ensureSchema(sql);
  const mailbox = dependencies.mailbox || gmailMailbox(env);
  if (!mailbox) throw new Error("NETWORK_CRM_GMAIL_MAILBOX is not configured.");
  const accessToken = await (dependencies.getAccessToken || getGmailAccessToken)(env, fetchImpl);
  if (!accessToken) throw new Error("Gmail review is not configured.");
  const loadedState = await (dependencies.loadSyncState || loadSyncState)(sql, mailbox);
  // One bounded rescan on this screening upgrade; retain old decisions via receipts/root proposals.
  const state = loadedState && Number(loadedState.review_version || 1) >= REVIEW_VERSION ? loadedState : null;
  const lookbackDays = Math.max(1, Math.min(Number(env.NETWORK_CRM_GMAIL_INITIAL_LOOKBACK_DAYS) || DEFAULT_LOOKBACK_DAYS, 60));
  const batchSize = catchUp ? 100 : Math.max(1, Math.min(Number(env.NETWORK_CRM_GMAIL_REVIEW_BATCH_SIZE) || DEFAULT_REVIEW_BATCH_SIZE, 100));
  const since = state?.window_since || state?.last_successful_at || new Date(now.getTime() - lookbackDays * 86400000).toISOString();
  const until = state?.window_until || now.toISOString();
  const pageToken = state?.next_page_token || '';
  const list = await (dependencies.listMessages || (async (token, date, page, upper) => {
    const query = `after:${Math.floor(new Date(date).getTime() / 1000) - 1} before:${Math.ceil(new Date(upper).getTime() / 1000)} -from:me`;
    return gmailRequest(token, `/messages?q=${encodeURIComponent(query + ' -in:spam -in:trash -in:drafts')}&maxResults=${batchSize}${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`, fetchImpl);
  }))(accessToken, since, pageToken, until);
  const listed = Array.isArray(list.messages) ? list.messages : [];
  const messages = [...new Map(listed.map(item => [item.id, item])).values()];
  const duplicateIds = listed.length - messages.length;
  const result = { scanned: duplicateIds, proposed: 0, approximated: 0, duplicates: duplicateIds, skipped: 0, has_more: Boolean(list.nextPageToken) };
  const aliases = mailboxAliases(mailbox, env);
  const engagements = await (dependencies.loadEngagementContext || loadEngagementContext)(sql);
  const retryItems = await (dependencies.loadRetries || retries.loadRetries)(sql, mailbox, now);
  const retryIds = new Set(retryItems.map(item => item.id));
  const dueRetries = retryItems.filter(item => Number(item.attempts||0)<2 && (!item.next_attempt_at || new Date(item.next_attempt_at) <= now)).slice(0, 2);
  const work = [...messages, ...dueRetries.filter(item => !messages.some(original => original.id === item.id))];
  const seen = dependencies.alreadyReviewed ? null : await (dependencies.reviewedIds || reviewedIds)(sql, work.map(item => item.id));
  const excluded = [];
  const clearRetry = id => (dependencies.clearRetry || retries.clearRetry)(sql, mailbox, id);
  const emailMatches = new Map(), nameMatches = new Map();
  let incomplete = false;
  let blocked = false;
  // Persist the fixed window before any provider calls, so retries do not chase a moving inbox.
  await (dependencies.saveSyncState || saveSyncState)(sql, mailbox, state?.last_successful_at || null,
    { nextPageToken: pageToken, since, until });
  async function processItem(item) {
    result.scanned++;
    const deferred = retryItems.find(retry => retry.id === item.id);
    if (deferred?.next_attempt_at && new Date(deferred.next_attempt_at) > now) return;
    if (seen ? seen.has(item.id) : await dependencies.alreadyReviewed(sql, item.id)) {
      if (retryIds.has(item.id)) await clearRetry(item.id);
      result.duplicates++; return;
    }
    const reservation = await limits.claim(sql,mailbox,item.id,now,deferred?.attempts || 0);
    if(!reservation.allowed) {
      if(reservation.reason==='retry_limit') {
        await (dependencies.holdReview || retries.holdReview)(sql,mailbox,item.id);
        result.retry_exhausted=(result.retry_exhausted||0)+1;return;
      }
      blocked=true;incomplete=true;result.has_more=true;result.paused=reservation.reason;
      return;
    }
    let usage = {rejected:true};
    try {
    const raw = await (dependencies.getMessage || (async (token, id) => gmailRequest(token, `/messages/${encodeURIComponent(id)}?format=full`, fetchImpl)))(accessToken, item.id);
    const normalized = normalizedInboundMessage(raw, mailbox, aliases);
    if (!normalized || !normalized.bodyText.trim()) {
      excluded.push(item.id);
      seen?.add(item.id);
      if (retryIds.has(item.id)) await clearRetry(item.id);
      result.skipped += 1; return;
    }
    const findByEmail = dependencies.findContactByEmail || findContactByEmail;
    const participants = [normalized.sender, ...normalized.recipients].filter(person => ![mailbox, ...aliases].includes(person.email)).slice(0, 24);
    const people = [];
    for (const person of participants) {
      if (people.some(item => item.email === person.email)) continue;
      if (!emailMatches.has(person.email)) emailMatches.set(person.email, findByEmail(sql, person.email));
      const exact = await emailMatches.get(person.email);
      const nameKey = normalizeName(person.name);
      if (!exact && !nameMatches.has(nameKey)) nameMatches.set(nameKey, (dependencies.findUniqueContactByName || findUniqueContactByName)(sql, person.name, false));
      const contact = exact || await nameMatches.get(nameKey);
      // Send only participant context, not the private contact history, to the relevance screen.
      people.push({ ...person, matchMethod: exact ? 'email' : contact ? 'unique_name' : 'unmatched',
        contact: contact ? { id: contact.id, name: contact.name, email: contact.email || (exact ? person.email : ''),
          emailAliases:Array.isArray(contact.emailAliases)?contact.emailAliases:[],position:contact.position || '',
          additionalRoles:(Array.isArray(contact.additionalRoles)?contact.additionalRoles:[]).map(role=>({company:role.company,position:role.position})),
          company: contact.company || '', followUpDate:contact.followUpDate || '' } : null });
    }
    const contactIds = people.filter(person => person.contact).map(person => String(person.contact.id));
    const contextEngagements = engagements.filter(item => (item.contactIds || []).some(id => contactIds.includes(String(id)))
      || (item.organization && `${normalized.subject} ${normalized.bodyText}`.toLowerCase().includes(item.organization.toLowerCase())));
    const context = { people, engagements: contextEngagements };
    let proposals;
    try {
      usage=undefined;
      const assessment = await (dependencies.assessEmail || assessEmail)(normalized, context, env, fetchImpl, {
        retry: retryIds.has(item.id),onUsage:value=>{usage=value;}
      });
      proposals = buildProposals(normalized, assessment, context);
    } catch (error) {
      // Log a fixed category only: never message content, participant details or provider bodies.
      const reason = /^(provider_\d{3}|truncated)$/.test(error?.code || '') ? error.code
        : error?.name === 'TimeoutError' ? 'timeout'
        : /no valid grounded actions/.test(error?.message || '') ? 'ungrounded_actions' : 'invalid_assessment';
      console.warn('Gmail assessment deferred:', reason);
      await (dependencies.deferReview || retries.deferReview)(sql, mailbox, item.id);
      result.deferred = (result.deferred || 0) + 1;
      return;
    }
    result.approximated += new Set(proposals.filter(proposal => proposal.proposalType === 'update_contact' && proposal.reviewContext.matchMethod === 'unique_name').map(proposal=>proposal.matchedContactId)).size;
    const saved = await (dependencies.saveBusinessReview || saveBusinessReview)(sql, item.id, proposals);
    seen?.add(item.id);
    if (retryIds.has(item.id)) await clearRetry(item.id);
    result.proposed += Number(saved.inserted);
    if (!saved.claimed) result.duplicates++;
    else if (!proposals.length) result.skipped++;
    } finally {await limits.settle(sql,mailbox,item.id,reservation,usage);}
  }
  // A small bounded worker pool overlaps network waits without skipping an unfinished page.
  // Wait for all in-flight work even on a storage failure before returning the error.
  let next = 0, failure;
  async function worker() {
    while (next < work.length && !failure && !blocked) {
      if (Date.now() - started > 40000) break;
      const item = work[next++];
      try { await processItem(item); } catch (error) { failure = error; }
    }
  }
  await Promise.all(Array.from({length: catchUp ? 3 : 2}, worker));
  await (dependencies.saveExclusions || saveExclusions)(sql, excluded);
  if (failure) throw failure;
  if (next < messages.length) { incomplete = true; result.has_more = true; }
  await (dependencies.saveSyncState || saveSyncState)(sql, mailbox,
    result.has_more ? state?.last_successful_at || null : new Date(until).toISOString(),
    result.has_more ? { nextPageToken: incomplete ? pageToken : list.nextPageToken, since, until } : {});
  const retryPending = await (dependencies.retryCount || retries.retryCount)(sql, mailbox);
  if (retryPending) result.retry_pending = retryPending;
  result.limits = await limits.status(sql,mailbox,now);
  result.retry_exhausted=result.limits.retry_exhausted || result.retry_exhausted || 0;
  return result;
}

async function loadRecentEnrichmentState(sql, mailbox) {
  const rows = await sql`SELECT * FROM crm_gmail_recent_enrichment_state WHERE mailbox_email = ${mailbox}`;
  return rows[0] || null;
}

async function saveRecentEnrichmentState(sql, mailbox, checkpoint, progress) {
  await sql`INSERT INTO crm_gmail_recent_enrichment_state
    (mailbox_email, last_successful_at, last_run_at, next_page_token, window_since, window_until)
    VALUES (${mailbox}, ${checkpoint}, NOW(), ${progress.nextPageToken || null}, ${progress.since || null}, ${progress.until || null})
    ON CONFLICT (mailbox_email) DO UPDATE SET last_successful_at = EXCLUDED.last_successful_at,
      last_run_at = NOW(), next_page_token = EXCLUDED.next_page_token,
      window_since = EXCLUDED.window_since, window_until = EXCLUDED.window_until, updated_at = NOW()`;
}

async function runGmailEmailEnrichment({ sql, env = process.env, fetchImpl = fetch, dependencies = {}, recent = false, now = new Date() }) {
  const mailbox = dependencies.mailbox || gmailMailbox(env);
  if (!mailbox) throw new Error("NETWORK_CRM_GMAIL_MAILBOX is not configured.");
  const accessToken = await (dependencies.getAccessToken || getGmailAccessToken)(env, fetchImpl);
  if (!accessToken) throw new Error("Gmail review is not configured.");
  const state = await (recent
    ? dependencies.loadRecentEnrichmentState || loadRecentEnrichmentState
    : dependencies.loadEnrichmentState || loadEnrichmentState)(sql, mailbox);
  if (state?.completed) return { scanned: 0, proposed: 0, duplicates: 0, skipped: 0, completed: true };
  const batchSize = Math.max(1, Math.min(Number(env.NETWORK_CRM_GMAIL_ENRICHMENT_BATCH_SIZE) || DEFAULT_ENRICHMENT_BATCH_SIZE, 100));
  const since = recent ? state?.window_since || state?.last_successful_at || new Date(now.getTime() - 14 * 86400000).toISOString() : null;
  const until = recent ? state?.window_until || now.toISOString() : null;
  const query = recent
    ? `after:${Math.floor(new Date(since).getTime() / 1000) - 1} before:${Math.ceil(new Date(until).getTime() / 1000)}`
    : 'in:anywhere';
  const list = await (dependencies.listMessages || (async (token, pageToken) => gmailRequest(token, `/messages?includeSpamTrash=false&maxResults=${batchSize}&q=${encodeURIComponent(query)}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`, fetchImpl)))(accessToken, state?.next_page_token || "", query);
  const messages = Array.isArray(list.messages) ? list.messages : [];
  const result = { scanned: messages.length, proposed: 0, duplicates: 0, skipped: 0, completed: !list.nextPageToken };
  for (const item of messages) {
    const raw = await (dependencies.getMessage || (async (token, id) => gmailRequest(token, `/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Subject`, fetchImpl)))(accessToken, item.id);
    const candidate = enrichmentCandidate(raw, mailbox);
    if (!candidate) { result.skipped += 1; continue; }
    const contact = await (dependencies.findUniqueContactByName || findUniqueContactByName)(sql, candidate.person.name, true);
    if (!contact) { result.skipped += 1; continue; }
    const hasPending = await (dependencies.hasPendingEmailEnrichment || hasPendingEmailEnrichment)(sql, contact.id, candidate.person.email);
    if (hasPending) { result.duplicates += 1; continue; }
    const proposal = {
      source: "email",
      sourceMessageId: `enrichment:${candidate.messageId}:${candidate.person.email}`,
      sourceHash: sourceHash("email", `enrichment:${candidate.messageId}:${candidate.person.email}`),
      recipientEmail: candidate.person.email,
      occurredAt: candidate.occurredAt,
      proposalType: "update_contact",
      matchedContactId: String(contact.id),
      evidence: cleanText(`Direct Gmail conversation${candidate.subject ? `: ${candidate.subject}` : ""}. Suggested unique name match; save ${candidate.person.email}.`, 420),
      proposed: { note: "", email: candidate.person.email, status: null, followUpDate: "", lastContact: "" }
    };
    const status = await (dependencies.insertProposal || insertProposal)(sql, proposal);
    if (status === "created") result.proposed += 1;
    else result.duplicates += 1;
  }
  if (recent) {
    await (dependencies.saveRecentEnrichmentState || saveRecentEnrichmentState)(sql, mailbox,
      list.nextPageToken ? state?.last_successful_at || null : new Date(until).toISOString(),
      list.nextPageToken ? { nextPageToken: list.nextPageToken, since, until } : {});
  } else {
    await (dependencies.saveEnrichmentState || saveEnrichmentState)(sql, mailbox, list.nextPageToken || "", !list.nextPageToken);
  }
  return result;
}

module.exports = {
  textBody, headerMap,
  addressList,
  getGmailAccessToken,
  gmailRequest,
  gmailMailbox,
  findUniqueContactByName,
  hasPendingEmailEnrichment,
  normalizedInboundMessage,
  runGmailEmailEnrichment,
  runGmailReviewSync,
  mailboxAliases, alreadyReviewed, saveBusinessReview, reviewedIds, saveExclusions
};
