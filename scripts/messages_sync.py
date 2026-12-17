#!/usr/bin/python3
"""Read recent Apple Messages exports and submit private CRM summary drafts."""

import argparse
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import urllib.error
import urllib.request


APP_DIR = Path.home() / "Library" / "Application Support" / "Network CRM"
DEFAULT_CONFIG = APP_DIR / "messages-sync.json"
DEFAULT_STATE = APP_DIR / "messages-sync-state.json"
DEFAULT_UNMATCHED = APP_DIR / "messages-sync-unmatched.json"
DEFAULT_RECEIPTS = APP_DIR / "messages-sync-receipts.json"
DEFAULT_GROUP_RETRIES = APP_DIR / "messages-sync-group-retries.json"
DEFAULT_EXPORTER = APP_DIR / "bin" / "imessage-exporter"
SELF_NAME = "Andre"
TIMESTAMP = re.compile(
    r"(?m)^(?P<stamp>[A-Z][a-z]{2} \d{1,2}, \d{4}  \d{1,2}:\d{2}:\d{2} [AP]M)(?: \([^\n]*\))?\n"
)

BUSINESS_CONTEXT = re.compile(
    r"\b(clients?|customers?|projects?|proposals?|invoices?|contracts?|referrals?|"
    r"business|workflow|automation|automate|dashboard|prototype|consulting|"
    r"receivables|payables|profitability|implementation|deliverables?|scope|"
    r"vendor|integration|connector|power bi|business central|bc cloud|"
    r"ap/ar|ar/ap|nda|curriculum|website|webflow|software|sales|hiring|"
    r"career|job offer|introductions?|introduce[ds]?|introducing|intro|"
    r"connect (?:me|us|you|them|her|him)|product manager|change management|school districts?|ai)\b", re.IGNORECASE
)


def has_business_context(messages):
    """Gate unfamiliar senders locally; only inspect message bodies, not names/URLs."""
    for message in messages:
        body = str(message.get("body") or "").strip()
        if re.match(r'^(Liked|Loved|Laughed at|Emphasized|Disliked|Questioned)\s+[“"]', body):
            continue
        body = re.sub(r"https?://\S+", "", body)
        if len(re.findall(r"\b\w+\b", body)) >= 3 and BUSINESS_CONTEXT.search(body):
            return True
    return False


def normalize_name(value):
    return " ".join(re.sub(r"[^a-z0-9]+", " ", str(value or "").lower()).split())


def normalize_email(value):
    return str(value or "").strip().lower()


def normalize_phone(value):
    value = str(value or "").strip()
    digits = re.sub(r"\D", "", value)
    if len(digits) == 10:
        return "+1" + digits
    if len(digits) == 11 and digits.startswith("1"):
        return "+" + digits
    return "+" + digits if value.startswith("+") and digits else digits


def parse_export(text):
    matches = list(TIMESTAMP.finditer(text))
    messages = []
    for index, match in enumerate(matches):
        end = matches[index + 1].start() if index + 1 < len(matches) else len(text)
        block = text[match.end():end].strip()
        if not block or "\n" not in block:
            continue
        sender, body = block.split("\n", 1)
        body = body.strip()
        if not body:
            continue
        try:
            timestamp = dt.datetime.strptime(match.group("stamp"), "%b %d, %Y  %I:%M:%S %p")
            timestamp = timestamp.astimezone()
        except ValueError:
            continue
        messages.append({"at": timestamp, "sender": sender.strip(), "body": body})
    return messages


def build_indexes(contacts, confirmed=()):
    indexes = {"name": {}, "email": {}, "phone": {}}
    for contact in contacts:
        for field, normalizer in (
            ("name", normalize_name),
            ("email", normalize_email),
            ("phone", normalize_phone),
        ):
            raw_value = contact.get(field)
            if field == "name" and not raw_value:
                raw_value = contact.get("normalizedName")
            value = normalizer(raw_value)
            if value:
                indexes[field].setdefault(value, []).append(contact)
        aliases = contact.get("smsAliases", [])
        for address in contact.get("emailAliases", []) or []:
            if isinstance(address, str) and normalize_email(address) != normalize_email(contact.get("email")):
                indexes["email"].setdefault(normalize_email(address), []).append(contact)
        if isinstance(aliases, list):
            for alias in {normalize_name(alias) for alias in aliases if isinstance(alias, str)}:
                if alias and alias != normalize_name(contact.get("name") or contact.get("normalizedName")):
                    indexes["name"].setdefault(alias, []).append(contact)
    by_id = {str(contact["id"]): contact for contact in contacts}
    for match in confirmed:
        key = str(match.get("participant_key") or "")
        contact = by_id.get(str(match.get("contact_id")))
        if contact and key.startswith("phone:"):
            indexes["phone"][normalize_phone(key[6:])] = [contact]
        elif contact and key.startswith("email:"):
            indexes["email"][normalize_email(key[6:])] = [contact]
    return indexes


def match_contact(labels, indexes):
    matches = {}
    for label in labels:
        candidates = [label]
        candidates.extend(re.findall(r"[\w.+-]+@[\w.-]+", label))
        candidates.extend(re.findall(r"\+?\d[\d() .-]{8,}\d", label))
        for candidate in candidates:
            for field, normalizer in (
                ("email", normalize_email),
                ("phone", normalize_phone),
                ("name", normalize_name),
            ):
                value = normalizer(candidate)
                found = indexes[field].get(value, [])
                if len(found) > 1:
                    return None
                if len(found) == 1:
                    matches[str(found[0]["id"])] = found[0]
    if len(matches) == 1:
        return next(iter(matches.values()))
    if len(matches) > 1:
        return None

    # Contact cards often include a maiden or married name that the Mac card omits.
    # Accept a token-subset match only when it identifies exactly one CRM contact.
    subset_matches = {}
    all_contacts = {str(item["id"]): item for values in indexes["name"].values() for item in values}
    for label in labels:
        label_tokens = set(normalize_name(label).split())
        if len(label_tokens) < 2:
            continue
        for contact in all_contacts.values():
            contact_tokens = set(normalize_name(contact.get("name") or contact.get("normalizedName")).split())
            if len(contact_tokens) >= 2 and (label_tokens <= contact_tokens or contact_tokens <= label_tokens):
                subset_matches[str(contact["id"])] = contact
    return next(iter(subset_matches.values())) if len(subset_matches) == 1 else None


def is_likely_group(stem, other_senders, indexes):
    if len(other_senders) > 1 or " & " in stem or " and " in stem.lower() and " others" in stem.lower():
        return True
    exact_name = indexes["name"].get(normalize_name(stem), [])
    return ", " in stem and len(exact_name) != 1


def api_request(base_url, token, path, method="GET", payload=None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    request = urllib.request.Request(
        base_url.rstrip("/") + path,
        data=data,
        method=method,
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
            "User-Agent": "NetworkCRM-MessagesSync/1.0",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=90) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        raise RuntimeError("CRM API returned {}: {}".format(error.code, detail[:500])) from error


def read_json(path, default=None):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def write_private_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")
    os.chmod(temporary, 0o600)
    temporary.replace(path)


def isoformat(value):
    return value.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")


def conversation_key(value):
    return hashlib.sha256(str(value or "").encode("utf-8")).hexdigest()


def message_key(message):
    return conversation_key(isoformat(message["at"]) + "\n" + message["sender"] + "\n" + canonical_message_body(message["body"]))


def canonical_message_body(value):
    return re.sub(
        r"^/(?:Users/[^/\n]+/Library/Messages/Attachments|private/var/mobile/Library/SMS/Attachments|var/mobile/Library/SMS/Attachments)/(?:[^/\n]+/)*([^/\n]+)$",
        lambda match: "[attachment:" + match.group(1) + "]",
        str(value or "").replace("\r\n", "\n"), flags=re.MULTILINE,
    )


def select_unseen(messages, since, receipt):
    # Bootstrap without replaying old reviewed conversations. Subsequent runs
    # scan the overlap by message fingerprint, including late Mac arrivals.
    if receipt is None:
        return [item for item in messages if item["at"] > since]
    seen = set(receipt.get("seen", []))
    return [item for item in messages if message_key(item) not in seen and
            conversation_key(isoformat(item["at"]) + "\n" + item["sender"] + "\n" + item["body"]) not in seen]


def address_handles(value):
    return re.findall(r"[\w.+-]+@[\w.-]+|\+?\d[\d() .-]{6,}\d", str(value or ""))


def participant_identity(handle="", label=""):
    if "@" in handle:
        return "email:" + normalize_email(handle)
    if handle and re.fullmatch(r"[+\d(). -]+", handle) and len(re.sub(r"\D", "", handle)) >= 7:
        return "phone:" + normalize_phone(handle)
    return "label:" + conversation_key(normalize_name(label or handle))


def raw_group_index(command, folder):
    """Use the same exporter without Contacts substitution to retain actual sender handles."""
    database = Path(folder) / "empty-contacts.sqlite3"
    sqlite3.connect(database).close()
    raw_folder = Path(folder) / "raw-handles"
    raw_folder.mkdir(mode=0o700)
    raw_command = list(command)
    raw_command[raw_command.index("--export-path") + 1] = str(raw_folder)
    raw_command.extend(["--contacts-path", str(database)])
    result = subprocess.run(raw_command, capture_output=True, text=True, timeout=300)
    if result.returncode:
        # Do not invent a name-to-number pairing if raw metadata is unavailable.
        return {}
    index = {}
    for path in raw_folder.rglob("*.txt"):
        for message in parse_export(path.read_text(encoding="utf-8", errors="replace")):
            key = (isoformat(message["at"]), conversation_key(canonical_message_body(message["body"])))
            index.setdefault(key, set()).add(message["sender"])
    return index


def group_payload(messages, stem, raw_index):
    members, structured = {}, []
    def add(handle, label):
        key = participant_identity(handle, label)
        old = members.get(key)
        if not old or old["label"] == old["handle"]:
            members[key] = {"handle": handle, "label": label or handle}
        return key
    for handle in address_handles(stem):
        add(handle, handle)
    size = 0
    bounded = []
    for message in reversed(messages):
        if len(bounded) >= 300 or size + len(message["body"]) > 24000:
            break
        bounded.append(message)
        size += len(message["body"])
    if not bounded:
        raise RuntimeError("Group message exceeds the review window; no checkpoint advanced.")
    for message in reversed(bounded):
        self_message = normalize_name(message["sender"]) == normalize_name(SELF_NAME)
        handle = ""
        if not self_message:
            found = address_handles(message["sender"])
            if len(found) == 1:
                handle = found[0]
            else:
                candidates = raw_index.get((isoformat(message["at"]), conversation_key(canonical_message_body(message["body"]))), set())
                handles = {sender for sender in candidates if participant_identity(sender).startswith(("phone:", "email:"))}
                if len(handles) == 1:
                    handle = next(iter(handles))
            add(handle, message["sender"])
        structured.append({"at": isoformat(message["at"]), "senderHandle": handle,
                           "senderLabel": message["sender"], "isSelf": self_message, "body": message["body"]})
    return {"members": list(members.values()), "messages": structured}


def main():
    parser = argparse.ArgumentParser(description="Create Network.crm text-summary drafts.")
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    parser.add_argument("--state", type=Path, default=DEFAULT_STATE)
    parser.add_argument("--unmatched-report", type=Path, default=DEFAULT_UNMATCHED)
    parser.add_argument("--receipts", type=Path, default=DEFAULT_RECEIPTS)
    parser.add_argument("--lookback-hours", type=int, default=12)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    config = read_json(args.config, {})
    base_url = os.environ.get("NETWORK_CRM_URL") or config.get("url") or "https://network-crm-data.vercel.app"
    token = os.environ.get("NETWORK_CRM_AUTOMATION_TOKEN") or config.get("token")
    exporter = Path(os.environ.get("IMESSAGE_EXPORTER") or config.get("exporter") or DEFAULT_EXPORTER)
    if not token:
        raise SystemExit("Missing CRM access token. Run scripts/setup_messages_sync.sh first.")
    if not exporter.is_file():
        raise SystemExit("iMessage exporter is not installed. Run scripts/setup_messages_sync.sh first.")

    now = dt.datetime.now().astimezone()
    state = read_json(args.state, {})
    replay_groups = state.get("groupAttributionVersion", 1) < 2
    since_text = state.get("lastCompletedAt")
    try:
        since = dt.datetime.fromisoformat(since_text.replace("Z", "+00:00")) if since_text else None
    except (ValueError, AttributeError):
        since = None
    if since is None:
        since = now - dt.timedelta(hours=max(1, args.lookback_hours))

    receipts = read_json(args.receipts)
    receipt_baseline_exists = receipts is not None
    receipts = receipts or {"conversations": {}}
    conversation_receipts = receipts.setdefault("conversations", {})
    scan_since = min(since, now - dt.timedelta(hours=72))

    def record_outcome(key, all_messages, outcome, contact=None):
        if args.dry_run:
            return
        conversation_receipts[key] = {
            "seen": [message_key(item) for item in all_messages],
            "outcome": outcome,
            "contactId": str(contact["id"]) if contact else None,
            "checkedAt": isoformat(now),
            "latestMessageAt": isoformat(all_messages[-1]["at"]),
        }
        write_private_json(args.receipts, receipts)
        print("Messages outcome: conversation={} contact={} outcome={} at={}".format(
            key[:16], str(contact["id"]) if contact else "unmatched", outcome, isoformat(now)))

    directory = api_request(base_url, token, "/api/automation/text-summaries")
    group_retry_path = DEFAULT_GROUP_RETRIES if args.receipts == DEFAULT_RECEIPTS else args.receipts.with_name(args.receipts.stem + "-group-retries.json")
    try:
        group_retries = json.loads(group_retry_path.read_text(encoding="utf-8"))
        if not isinstance(group_retries, dict):
            raise ValueError("Invalid group retry queue")
    except FileNotFoundError:
        group_retries = {}
    except (ValueError, json.JSONDecodeError):
        raise RuntimeError("Group retry queue could not be read; no messages discarded.")
    retry_proposals = 0
    def defer_group(payload, previous=None):
        previous = previous or {}
        attempts = int(previous.get("attempts") or 0) + 1
        delay = [15, 60, 360, 1440][min(attempts - 1, 3)]
        group_retries[payload["sourceKey"]] = {"payload": payload, "attempts": attempts,
            "nextAttemptAt": isoformat(now + dt.timedelta(minutes=delay))}
        write_private_json(group_retry_path, group_retries)
    if not args.dry_run:
        due = sorted(group_retries.values(), key=lambda item: item.get("nextAttemptAt", ""))
        for retry in [item for item in due if item.get("nextAttemptAt", "") <= isoformat(now)][:2]:
            try:
                retried = api_request(base_url, token, "/api/automation/text-summaries", "POST", {**retry["payload"], "retryAssessment": True})
                if retried.get("status") not in ("pending", "duplicate", "skipped"):
                    raise RuntimeError("Unexpected group retry response")
                group_retries.pop(retry["payload"]["sourceKey"], None)
                if retried.get("status") == "pending":
                    retry_proposals += int(retried.get("proposals") or 1)
                write_private_json(group_retry_path, group_retries)
            except (RuntimeError, TimeoutError, urllib.error.URLError):
                defer_group(retry["payload"], retry)
    contacts = directory.get("contacts", [])
    indexes = build_indexes(contacts, directory.get("participantMatches", []))
    contacts_by_id = {str(contact["id"]): contact for contact in contacts}
    decisions = {item.get("key"): item for item in directory.get("conversationDecisions", []) if item.get("key")}
    existing_unmatched = read_json(args.unmatched_report, {}).get("unmatched", [])
    stats = {"files": 0, "matched": 0, "unmatched": 0, "ignored": 0, "group": 0, "submitted": 0, "skipped": 0, "filtered": 0}
    stats["submitted"] = retry_proposals
    unmatched = []
    unmatched_observations = []

    with tempfile.TemporaryDirectory(prefix="network-crm-messages-") as folder:
        command = [
            str(exporter), "--format", "txt", "--copy-method", "disabled",
            "--export-path", folder, "--start-date", scan_since.astimezone().strftime("%Y-%m-%d"),
            "--custom-name", SELF_NAME, "--no-progress"
        ]
        result = subprocess.run(command, capture_output=True, text=True, timeout=300)
        if result.returncode != 0:
            raise SystemExit("Could not read Messages. Check Full Disk Access. " + result.stderr[-800:])

        paths = list(Path(folder).rglob("*.txt"))
        raw_index = None
        for path in paths:
            stats["files"] += 1
            all_messages = [item for item in parse_export(path.read_text(encoding="utf-8", errors="replace")) if item["at"] > scan_since]
            if not all_messages:
                continue
            stem = re.sub(r" - \d+$", "", path.stem)
            key = conversation_key(stem)
            messages = select_unseen(all_messages, since, conversation_receipts.get(key, {"seen": []} if receipt_baseline_exists else None))
            other_senders = sorted({item["sender"] for item in all_messages if normalize_name(item["sender"]) != normalize_name(SELF_NAME)})
            is_group = is_likely_group(stem, other_senders, indexes)
            if is_group and replay_groups:
                messages = all_messages
            if not messages:
                if key not in conversation_receipts:
                    record_outcome(key, all_messages, "baseline")
                continue
            labels = other_senders or [stem]
            decision = decisions.get(key, {})
            if decision.get("status") == "ignored":
                stats["ignored"] += 1
                record_outcome(key, all_messages, "ignored")
                continue
            if is_group:
                if not has_business_context(all_messages):
                    stats["group"] += 1
                    record_outcome(key, all_messages, "group_no_business_signal")
                    continue
                transcript = "\n\n".join("{}\n{}: {}".format(item["at"].isoformat(), item["sender"], item["body"]) for item in messages)[-24000:]
                if args.dry_run:
                    continue
                if raw_index is None:
                    raw_index = raw_group_index(command, folder)
                attributed = group_payload(all_messages, stem, raw_index)
                payload = {
                    "isGroup": True, "threadKey": key, "threadTitle": stem,
                    "participants": other_senders,
                    "sourceKey": conversation_key("group\n" + key + "\n" + "\n".join(message_key(item) for item in messages)),
                    "startedAt": isoformat(messages[0]["at"]), "endedAt": isoformat(messages[-1]["at"]),
                    "messageCount": len(messages), "transcript": transcript,
                    **attributed,
                }
                try:
                    response = api_request(base_url, token, "/api/automation/text-summaries", "POST", payload)
                except (RuntimeError, TimeoutError, urllib.error.URLError):
                    defer_group(payload)
                    record_outcome(key, all_messages, "group_deferred")
                    continue
                outcome = response.get("status")
                if outcome not in ("pending", "duplicate", "skipped"):
                    raise RuntimeError("Unexpected group SMS import outcome; checkpoint not advanced.")
                record_outcome(key, all_messages, "group_" + outcome)
                stats["submitted" if outcome == "pending" else "skipped"] += int(response.get("proposals") or 1) if outcome == "pending" else 1
                continue
            observation = {
                "key": key,
                "label": labels[0] if labels else stem,
                "latestMessageAt": isoformat(messages[-1]["at"]),
            }
            contact = contacts_by_id.get(str(decision.get("contactId"))) if decision.get("status") == "matched" else None
            if contact is None:
                contact = match_contact(labels + [stem], indexes)
            if not contact:
                if not has_business_context(messages):
                    stats["filtered"] += 1
                    record_outcome(key, all_messages, "unfamiliar_no_business_signal")
                    continue
                if decision.get("status") == "dismissed":
                    unmatched_observations.append(observation)
                    continue
                stats["unmatched"] += 1
                unmatched_observations.append(observation)
                unmatched.append({
                    "key": key,
                    "participant": labels[0] if labels else stem,
                    "conversation": stem,
                    "latestMessageAt": isoformat(messages[-1]["at"]),
                })
                continue
            stats["matched"] += 1
            transcript = "\n\n".join(
                "{}\n{}: {}".format(item["at"].isoformat(), item["sender"], item["body"])
                for item in messages
            )[-24000:]
            fingerprint = conversation_key(str(contact["id"]) + "\n" + "\n".join(message_key(item) for item in messages))
            source_messages = [{"at": isoformat(item["at"]), "isSelf": normalize_name(item["sender"]) == normalize_name(SELF_NAME),
                                "body": item["body"]} for item in messages]
            if len(source_messages) > 300 or sum(len(item["body"]) for item in source_messages) > 24000:
                raise RuntimeError("Direct SMS exceeds the source-message window; no checkpoint advanced.")
            if args.dry_run:
                continue
            response = api_request(base_url, token, "/api/automation/text-summaries", "POST", {
                "contactId": contact["id"],
                "sourceKey": fingerprint,
                "startedAt": isoformat(messages[0]["at"]),
                "endedAt": isoformat(messages[-1]["at"]),
                "messageCount": len(messages),
                "transcript": transcript,
                "messages": source_messages,
            })
            outcome = response.get("status")
            if outcome not in ("pending", "duplicate", "skipped"):
                raise RuntimeError("Unexpected SMS import outcome; checkpoint not advanced.")
            record_outcome(key, all_messages, outcome, contact)
            if response.get("status") == "pending":
                stats["submitted"] += 1
            else:
                stats["skipped"] += 1

    if unmatched_observations and not args.dry_run:
        api_request(base_url, token, "/api/automation/text-summaries", "POST", {
            "type": "unmatched",
            "conversations": unmatched_observations,
        })

    unmatched_by_conversation = {
        item.get("conversation") or item.get("participant"): item
        for item in existing_unmatched
        if item.get("participant") and not match_contact(
            [item.get("participant", ""), item.get("conversation", "")], indexes
        )
    }
    unmatched_by_conversation.update({
        item.get("conversation") or item.get("participant"): item for item in unmatched
    })
    cutoff = now.astimezone(dt.timezone.utc) - dt.timedelta(days=30)
    retained_unmatched = []
    for item in unmatched_by_conversation.values():
        try:
            latest = dt.datetime.fromisoformat(item["latestMessageAt"].replace("Z", "+00:00"))
        except (KeyError, TypeError, ValueError):
            continue
        if latest >= cutoff:
            retained_unmatched.append(item)
    write_private_json(args.unmatched_report, {
        "generatedAt": isoformat(now),
        "unmatched": sorted(retained_unmatched, key=lambda item: item["latestMessageAt"], reverse=True),
    })
    if not args.dry_run:
        receipts["conversations"] = {key: value for key, value in conversation_receipts.items()
            if value.get("checkedAt", "") >= isoformat(now - dt.timedelta(days=7))}
        write_private_json(args.receipts, receipts)
        write_private_json(args.state, {"lastCompletedAt": isoformat(now), "groupAttributionVersion": 2})
    print("Messages sync: {matched} matched, {submitted} awaiting review, {skipped} skipped, {unmatched} unmatched, {filtered} unfamiliar personal threads filtered locally, {ignored} ignored, {group} low-signal group threads filtered. {} group assessments queued for retry.".format(len(group_retries), **stats))


if __name__ == "__main__":
    main()
