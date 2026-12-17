# Network.crm

Network.crm is a private, local-first contact CRM with cloud persistence. Contacts remain the source of truth for people and follow-ups. Applications and Engagements are separate record types with their own views and cloud-sync lanes.

### App Icons

The Connected N brand lives in `icons/connected-n.svg`. PNG app/touch icons and
`favicon.ico` are generated with `node scripts/build_brand_icons.cjs` (requires
`sharp` on the Node module path). iOS may cache an existing home-screen shortcut's
artwork; remove only that shortcut and add the CRM again from Safari's Share menu
to refresh it. This does not delete cloud CRM records.

### Remember This Device

Sign-in defaults to 30 days. On personal devices, check **Remember this device for
one year** at sign-in, or enable it in **Settings** while already signed in. Each
browser opts in separately. Turning it off starts a new 30-day session. The access
key is not stored in browser storage; the server issues a signed HttpOnly, Secure,
SameSite=Strict cookie with a bounded expiration. Existing sessions remain valid.
Clearing cookies, signing out, or rotating the primary access key ends the session.

## Create Contacts From Communication Review

SMS source identities normalize only exporter attachment-folder paths, retaining
the attachment filename, author, timestamp and full text. The Mac collector keeps
its existing checkpoints (including compatibility with old receipt hashes), and
passes individual direct-message sources to the server. Atomic message receipts
are scoped separately to each direct contact or group thread, so repeat/overlap
scans cannot claim the same source again. Group imports also canonicalize stored
legacy evidence; new direct imports retain source evidence for audit. Already
processed direct messages are context only, not another note. No summaries are
merged merely because their wording or topic is similar.

Pure fantasy/sports chatter is rejected before group AI assessment when detected,
and checked again against the speaker's new source messages and proposed summary.
Athlete retirement/injury news, playoff/draft regrets, league money and hobby AI
betting tools are not CRM opportunities. Separate concrete work offers, client
needs, introductions and meaningful unrelated personal updates remain eligible.
The review GET also hides matching legacy pending noise without deleting records
or modifying any previously approved contact/engagement notes.

SMS review rechecks pending identities against current saved matches and active
contact phone/email fields on every load. Resolved participants are collapsed;
only new, name-suggested, or ambiguous identities request confirmation. A name-only
export entry is hidden as a duplicate only when its exact full label identifies
unanimously resolved handles in that same roster, with no conflicting identity.
This does not save a global name-to-number inference or change source message
keys. Explicit full-name confirmations can be remembered, but a new number with
that name still requires confirmation unless it matches a contact phone/email.

Unmatched group-SMS participants with a real source phone/email have a **Create
contact** action. Review the name, optional company/title/email, relationship tier
and optional relationship note, then choose **Create & match**. The server creates
the profile and remembers the participant mapping atomically; it does not approve
the SMS summary. Existing name/phone/email candidates require an explicit choice
instead of silently creating a duplicate. Repeat requests reuse a confirmed map.
Source handles stay fixed, numeric IDs are allocated in the database (including
tombstones), and unsaved review drafts are preserved. Tests use temporary SQL
tables and fictional browser fixtures; no real contact is seeded automatically.

## Granola Identity Safety

Granola imports require `sourceParticipants: [{name,email}]` copied from the
meeting's actual participant metadata. A CRM lookup is not source identity
evidence. If a meeting only names "Eric" and has no external attendees listed,
the automation must submit that unresolved name without a guessed surname/email;
the server retains it for review rather than writing a contact note. Conflicting
full surnames never auto-match, even with a submitted matching email. Source
metadata and the submitted participant are retained on import receipts for audit.

## Email Screening

Email screening uses `claude-haiku-5-5`, with low effort for first assessments and
medium effort for deferred retries. Both use a 3,000-token output ceiling; there is
no automatic Sonnet escalation for email. This model-only migration retains review
version 2, existing receipts, and the scan cursor, so it does not rescan history.
SMS and interactive AI features retain their existing model configurations.

Email screening is capped at $5 per calendar month and 500 first-time message
checks per day, using America/New_York dates. These are shared by manual and
scheduled scans, not per browser. One automatic retry is allowed; exhausted
messages remain in the retry store, with Gmail links in Communication Review.
Budget/daily pauses preserve the current scan page so overflow is resumed, not
discarded. Already-reviewed messages do not consume the daily quota; retries
consume budget but not another daily slot. The scheduled helper stops catch-up
when paused. Address enrichment uses deterministic matching, not Claude, and is
not part of this AI budget.

The budget ledger starts when this protection is enabled; it does not reconstruct
earlier Anthropic charges. It is email-only, not an account-wide Claude spending
limit. It reserves worst-case Haiku 5.5 short-context cost before each request,
then settles against reported token usage, including thinking/cache tokens. Input
payloads are bounded at 60KB and output at 3,000 tokens. Missing usage (for example
a network timeout) keeps the full reservation conservatively; rejected requests
with no usage are refunded. Communication Review warns at 80% and displays the
retained queue at the cap. A crash can leave a conservative reservation charged;
this favors under-spending over exceeding the cap. Rates live in
`lib/email-review-limits.js` and must be revisited if the email model changes.

## Engagements

The Engagements view tracks prospective pursuits and active client work without turning Network.crm into a project-management tool. Each record has a current state, opportunity/problem, optional commercial hypothesis, next milestone and date, linked CRM people, working-document links, and a dated notes timeline.

Existing cloud datasets do not require a manual data conversion. Missing `engagements` data defaults to an empty list, and older engagement field shapes are normalized when loaded. Linked contacts are references only; editing an engagement does not edit a contact record.

### Pursuit groups

An engagement can be marked as a pursuit group to hold shared team, product, and working-model context. Individual pursuits can belong to one group, while retaining their own status, current state, people, notes, and next milestone. Groups do not nest. The group detail view provides the roll-up and lets you add another child pursuit.

The private `POST /api/automation/engagement-groups` endpoint is limited to inspecting or converting one exact existing engagement into a group. It requires the Network CRM automation bearer token and never creates, edits, or deletes contacts. Child pursuits are created through the existing protected engagement endpoint and validate that their `group_id` is an active top-level group.

See [docs/engagement-examples.md](docs/engagement-examples.md) for copy-ready examples to create after deployment. The repository does not seed these into production.

## SMS note destinations

Communication Review suggests an engagement for work-related SMS when the contact is linked to it (or their company exactly matches its organization after normalizing company suffixes). Personal exchanges and ambiguous matches default to contact notes. Closed/archived/deleted engagements are excluded; on-hold engagements are available for manual selection but not suggested. The Save to selector lets you override the destination before approval. Suggested engagement items also appear inside that engagement's detail screen.

Engagement-oriented summaries retain decisions, rationale, artifacts, dependencies, and stated next steps in 3-5 bullets using the existing summarization call, not an additional AI request. Approval appends a dated SMS note to exactly one destination. Saving to an engagement does not change contact notes, status, follow-up date, or last-contact date. Approval is atomic and cannot add the same queued SMS twice. Nothing is auto-approved.

The existing `/api/automation/recent-notes` feed still returns contact notes only; consumers needing engagement timelines should use the protected engagement data endpoint rather than expect work notes in the contact feed. No migration or production seed is required.

## Verification

`node scripts/verify_engagement_mobile.cjs` runs optional Playwright layout and
interaction checks against fictional engagements at 375, 390, 430, and 1440px.
Playwright must be available on the Node module path. Screenshots go to `outputs/`;
the fixture never connects to the CRM database or production API.

```bash
npm test
```
