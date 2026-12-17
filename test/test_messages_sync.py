import datetime as dt
import importlib.util
from pathlib import Path
import unittest
import tempfile
from unittest.mock import patch
import json
import types


SPEC = importlib.util.spec_from_file_location(
    "messages_sync", Path(__file__).parents[1] / "scripts" / "messages_sync.py"
)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class MessagesSyncTests(unittest.TestCase):
    def test_attachment_identity_ignores_folder_changes_but_preserves_content_and_new_replies(self):
        when = dt.datetime(2026, 12, 14, 23, 26, 6, tzinfo=dt.timezone.utc)
        old = {"at": when, "sender": "Dan Example", "body": "/Users/example/Library/Messages/Attachments/old/path/IMG_1234.mov\nExample.com"}
        moved = {**old, "body": old["body"].replace("old/path", "new/folder")}
        self.assertEqual(MODULE.message_key(old), MODULE.message_key(moved))
        receipt = {"seen": [MODULE.message_key(old)]}
        self.assertEqual(MODULE.select_unseen([moved], when, receipt), [])
        reply = {**moved, "at": when + dt.timedelta(minutes=1), "body": "The client approved the proposal."}
        self.assertEqual(MODULE.select_unseen([moved, reply], when, receipt), [reply])
        self.assertNotEqual(MODULE.message_key(old), MODULE.message_key({**moved, "body": moved["body"].replace("1234", "5678")}))
        legacy = MODULE.conversation_key(MODULE.isoformat(when) + "\n" + old["sender"] + "\n" + old["body"])
        self.assertEqual(MODULE.select_unseen([old], when, {"seen": [legacy]}), [])

    def test_raw_group_attribution_tolerates_attachment_folder_changes(self):
        when = dt.datetime(2026, 12, 14, 23, 26, 6, tzinfo=dt.timezone.utc)
        body = "/Users/example/Library/Messages/Attachments/old/path/IMG_1234.mov\nExample.com"
        key = (MODULE.isoformat(when), MODULE.conversation_key(MODULE.canonical_message_body(body)))
        result = MODULE.group_payload([{"at": when, "sender": "Dan Example", "body": body.replace("old/path", "new/folder")}], "Dan & Pat", {key: {"+15555550111"}})
        self.assertEqual(result["messages"][0]["senderHandle"], "+15555550111")

    def test_direct_rescans_skip_moved_attachments_but_submit_new_reply(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "exporter").touch()
            (root / "config.json").write_text(json.dumps({"token": "synthetic", "exporter": str(root / "exporter")}))
            now = dt.datetime.now().astimezone()
            stamp = (now - dt.timedelta(minutes=10)).strftime("%b %d, %Y  %I:%M:%S %p")
            reply_stamp = (now - dt.timedelta(minutes=5)).strftime("%b %d, %Y  %I:%M:%S %p")
            requests, exports = [], []
            def api(url, token, path, method="GET", payload=None):
                if method == "GET":
                    return {"contacts": [{"id": "1", "name": "Cliff Example"}], "conversationDecisions": []}
                requests.append(payload)
                return {"status": "pending", "id": "91"}
            def export(command, **kwargs):
                exports.append(command)
                target = Path(command[command.index("--export-path") + 1])
                body = stamp + "\nCliff Example\n/Users/example/Library/Messages/Attachments/folder" + str(len(exports)) + "/IMG_1234.mov\nThe client project preview.\n"
                if len(exports) == 3:
                    body += "\n" + reply_stamp + "\nCliff Example\nThe client approved the proposal.\n"
                (target / "Cliff Example.txt").write_text(body)
                return types.SimpleNamespace(returncode=0)
            args = ["messages_sync.py", "--config", str(root / "config.json"), "--state", str(root / "state.json"),
                    "--receipts", str(root / "receipts.json"), "--unmatched-report", str(root / "unmatched.json")]
            with patch("sys.argv", args), patch.object(MODULE, "api_request", side_effect=api), patch.object(MODULE.subprocess, "run", side_effect=export):
                MODULE.main()
                MODULE.main()
                self.assertEqual(len(requests), 1)
                MODULE.main()
            self.assertEqual(len(requests), 2)
            self.assertEqual(requests[1]["messageCount"], 1)
            self.assertEqual(requests[1]["messages"][0]["body"], "The client approved the proposal.")
            self.assertFalse(requests[1]["messages"][0]["isSelf"])

    def test_confirmed_group_number_match_is_reused_for_direct_sms(self):
        contacts = [{"id": "1", "name": "Dan Example", "phone": ""}, {"id": "2", "name": "Old Number Owner", "phone": "+15555550111"}]
        indexes = MODULE.build_indexes(contacts, [{"participant_key": "phone:+15555550111", "contact_id": "1"}])
        self.assertEqual(MODULE.match_contact(["+15555550111"], indexes)["id"], "1")

    def test_failed_group_is_retained_privately_and_does_not_block_other_conversations(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "exporter").touch()
            (root / "config.json").write_text(json.dumps({"token": "synthetic", "exporter": str(root / "exporter")}))
            now = dt.datetime.now().astimezone()
            stamp = (now - dt.timedelta(minutes=5)).strftime("%b %d, %Y  %I:%M:%S %p")
            requests = []
            def api(url, token, path, method="GET", payload=None):
                if method == "GET":
                    return {"contacts": [], "conversationDecisions": []}
                requests.append(payload)
                if len(requests) == 1:
                    raise RuntimeError("assessment unavailable")
                return {"status": "pending", "proposals": 1}
            def export(command, **kwargs):
                target = Path(command[command.index("--export-path") + 1])
                (target / "Dan & Pat.txt").write_text(stamp + "\nDan Example\nWe have a project opportunity for you.\n")
                return types.SimpleNamespace(returncode=0)
            args = ["messages_sync.py", "--config", str(root / "config.json"), "--state", str(root / "state.json"),
                    "--receipts", str(root / "receipts.json"), "--unmatched-report", str(root / "unmatched.json")]
            with patch("sys.argv", args), patch.object(MODULE, "api_request", side_effect=api), patch.object(MODULE.subprocess, "run", side_effect=export):
                MODULE.main()
                retries = json.loads((root / "receipts-group-retries.json").read_text())
                self.assertEqual(len(retries), 1)
                self.assertEqual(next(iter(retries.values()))["payload"]["messages"][0]["body"], "We have a project opportunity for you.")
                self.assertEqual(json.loads((root / "state.json").read_text())["groupAttributionVersion"], 2)
                for retry in retries.values():
                    retry["nextAttemptAt"] = "2020-01-01T00:00:00Z"
                MODULE.write_private_json(root / "receipts-group-retries.json", retries)
                MODULE.main()
            self.assertTrue(requests[1]["retryAssessment"])
            self.assertEqual(json.loads((root / "receipts-group-retries.json").read_text()), {})

    def test_group_handles_are_paired_only_by_exact_raw_export_evidence(self):
        when = dt.datetime(2026, 11, 24, 14, 0, tzinfo=dt.timezone.utc)
        message = {"at": when, "sender": "Dan Example", "body": "Yes, please make the introduction."}
        key = (MODULE.isoformat(when), MODULE.conversation_key(message["body"]))
        result = MODULE.group_payload([message], "+15555550111, +15555550222", {key: {"+15555550111"}})
        self.assertEqual(result["messages"][0]["senderHandle"], "+15555550111")
        self.assertEqual(result["members"][0]["label"], "Dan Example")
        self.assertEqual(result["members"][1]["label"], "+15555550222")
        ambiguous = MODULE.group_payload([message], "+15555550111, +15555550222", {key: {"+15555550111", "+15555550222"}})
        self.assertEqual(ambiguous["messages"][0]["senderHandle"], "")
        self.assertEqual(len(ambiguous["members"]), 3)

    def test_group_context_keeps_whole_messages_and_owner_identity(self):
        when = dt.datetime(2026, 11, 24, 14, 0, tzinfo=dt.timezone.utc)
        messages = [{"at": when, "sender": "Andre", "body": "Can I introduce you to Lisa?"},
                    {"at": when + dt.timedelta(minutes=1), "sender": "+15555550111", "body": "Yes, please."}]
        result = MODULE.group_payload(messages, "+15555550111, +15555550222", {})
        self.assertTrue(result["messages"][0]["isSelf"])
        self.assertEqual(result["messages"][1]["senderHandle"], "+15555550111")
        self.assertEqual(result["messages"][0]["body"], messages[0]["body"])

    def test_group_run_queues_business_without_matching_and_dedupes_second_run(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            exporter = root / 'exporter'
            exporter.touch()
            config = root / 'config.json'
            config.write_text(json.dumps({'token': 'synthetic', 'exporter': str(exporter)}))
            now = dt.datetime.now().astimezone()
            stamp = (now - dt.timedelta(minutes=10)).strftime('%b %d, %Y  %I:%M:%S %p')
            (root / 'state.json').write_text(json.dumps({'lastCompletedAt': MODULE.isoformat(now - dt.timedelta(hours=1))}))
            requests = []
            def api(url, token, path, method='GET', payload=None):
                if method == 'GET':
                    return {'contacts': [{'id': '789', 'name': 'Mike Example'}], 'conversationDecisions': []}
                requests.append(payload)
                return {'status': 'pending', 'id': '91'}
            def export(command, **kwargs):
                target = Path(command[command.index('--export-path') + 1])
                (target / 'Mike & Samantha.txt').write_text(stamp + '\nAndre\nCould you connect me to the product manager?\n\n' + stamp + '\nSamantha Example\nI will reach out to him.\n')
                (target / 'Parents & Coaches.txt').write_text(stamp + '\nCoach\nCan you bring the bats to practice tomorrow?\n')
                return types.SimpleNamespace(returncode=0)
            args = ['messages_sync.py', '--config', str(config), '--state', str(root / 'state.json'), '--receipts', str(root / 'receipts.json'), '--unmatched-report', str(root / 'unmatched.json')]
            with patch('sys.argv', args), patch.object(MODULE, 'api_request', side_effect=api), patch.object(MODULE.subprocess, 'run', side_effect=export):
                MODULE.main()
                MODULE.main()
            self.assertEqual(len(requests), 1)
            self.assertTrue(requests[0]['isGroup'])
            self.assertNotIn('contactId', requests[0])
            self.assertEqual(requests[0]['participants'], ['Samantha Example'])
            receipts = json.loads((root / 'receipts.json').read_text())['conversations']
            self.assertEqual(receipts[MODULE.conversation_key('Mike & Samantha')]['outcome'], 'group_pending')
            self.assertEqual(receipts[MODULE.conversation_key('Parents & Coaches')]['outcome'], 'group_no_business_signal')

    def test_overlap_catches_late_arrivals_without_repeating_processed_messages(self):
        since = dt.datetime(2026, 10, 27, 15, tzinfo=dt.timezone.utc)
        old = {"at": since - dt.timedelta(hours=2), "sender": "Greg Booth", "body": "An earlier text"}
        late = {"at": since - dt.timedelta(hours=1), "sender": "Greg Booth", "body": "Would you be interested in some contract work on the strokepages.com project?"}
        receipt = {"seen": [MODULE.message_key(old)], "outcome": "skipped"}
        self.assertEqual(MODULE.select_unseen([old, late], since, receipt), [late])
        self.assertEqual(MODULE.select_unseen([old, late], since, {"seen": [MODULE.message_key(old), MODULE.message_key(late)]}), [])
        self.assertEqual(MODULE.select_unseen([late], since, {"seen": []}), [late])
        self.assertEqual(MODULE.select_unseen([old, late], since, None), [])

    def test_link_preview_text_survives_parsing(self):
        text = 'Oct 26, 2026  12:16:00 PM\nGreg Booth\nGood afternoon sir. Would you be interested in some contract work on the strokepages.com project?\nhttps://strokepages.com\n\n'
        messages = MODULE.parse_export(text)
        self.assertIn('interested in some contract work', messages[0]['body'])
        self.assertTrue(MODULE.has_business_context(messages))

    def test_verified_alias_matches_without_guessing_nicknames(self):
        samantha = {"id": "863", "name": "Samantha Rabinowicz Booth", "smsAliases": ["Sammy Booth"]}
        self.assertEqual(MODULE.match_contact(["Sammy Booth"], MODULE.build_indexes([samantha]))["id"], "863")
        self.assertIsNone(MODULE.match_contact(["Sam Booth"], MODULE.build_indexes([samantha])))
        other = {"id": "999", "name": "Sammy Booth"}
        self.assertIsNone(MODULE.match_contact(["Sammy Booth"], MODULE.build_indexes([samantha, other])))
        self.assertIsNone(MODULE.match_contact(["Sammy Booth", "Other Person"], MODULE.build_indexes([samantha, {"id": "998", "name": "Other Person"}])))

    def test_introduction_exchange_qualifies_for_review(self):
        for body in [
            "Yup happy to chat. You can connect us",
            "Would you possibly be able to connect me? I have feedback and add-on ideas for their product manager.",
            "She is a change management expert working with school districts / education groups.",
            "Happy to make an intro.",
            "Could you introduce her to the principal?",
        ]:
            self.assertTrue(MODULE.has_business_context([{"body": body}]), body)

    def test_business_gate_keeps_work_discussion(self):
        for body in [
            "I suggest waiting for BC Cloud before investing in the connector.",
            "The invoice is ready.",
            "Can I introduce you to a business owner?",
        ]:
            self.assertTrue(MODULE.has_business_context([{"body": body}]), body)

    def test_business_gate_skips_personal_logistics_and_keyword_noise(self):
        for body in [
            "Can you pick up the kids at three?",
            "Tuesday at noon works, see you then!",
            "Sounds good!", "Let's go to the fair.",
            'Liked “The client proposal is ready”',
            "Look at this https://example.com/client/proposal",
        ]:
            self.assertFalse(MODULE.has_business_context([{"body": body}]), body)
        self.assertFalse(MODULE.has_business_context([{"sender": "AI Consulting", "body": "Thanks!"}]))

    def test_parses_exporter_text(self):
        transcript = (
            "Jul 16, 2026  9:15:00 AM\nAndre\nWould next week work?\n\n"
            "Jul 16, 2026  9:20:00 AM (Read by you after 1 minute)\n"
            "Mary Claire Sullivan\nYes, Tuesday is good.\n\n"
        )
        messages = MODULE.parse_export(transcript)
        self.assertEqual(len(messages), 2)
        self.assertEqual(messages[0]["sender"], "Andre")
        self.assertEqual(messages[1]["body"], "Yes, Tuesday is good.")
        self.assertIsInstance(messages[0]["at"], dt.datetime)

    def test_matches_only_one_unambiguous_contact(self):
        contacts = [
            {"id": "1", "name": "Mary Claire Sullivan", "email": "mary@example.com", "phone": ""},
            {"id": "2", "name": "Jennifer Greene", "email": "", "phone": "+19145550199"},
        ]
        indexes = MODULE.build_indexes(contacts)
        self.assertEqual(MODULE.match_contact(["Mary Claire Sullivan"], indexes)["id"], "1")
        self.assertEqual(MODULE.match_contact(["(914) 555-0199"], indexes)["id"], "2")
        self.assertIsNone(MODULE.match_contact(["Unknown Person"], indexes))

    def test_matches_unique_name_subset_and_rejects_group_filename(self):
        contacts = [
            {"id": "1", "name": "Mary Claire (Sullivan) Mandeville", "email": "", "phone": ""},
            {"id": "2", "name": "Jennifer Greene", "email": "", "phone": ""},
        ]
        indexes = MODULE.build_indexes(contacts)
        self.assertEqual(MODULE.match_contact(["Mary Claire Sullivan"], indexes)["id"], "1")
        self.assertTrue(MODULE.is_likely_group("Mary Claire Sullivan, Jennifer Greene", ["Mary Claire Sullivan"], indexes))
        self.assertTrue(MODULE.is_likely_group("Mike & Samantha", ["Samantha Pessiki"], indexes))
        self.assertTrue(MODULE.is_likely_group("Named group", ["Mike", "Samantha"], indexes))
        self.assertFalse(MODULE.is_likely_group("Jennifer Greene", ["Jennifer Greene"], indexes))

    def test_writes_private_json(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "unmatched.json"
            MODULE.write_private_json(path, {"unmatched": [{"participant": "Example"}]})
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_conversation_keys_are_stable_and_private(self):
        self.assertEqual(MODULE.conversation_key("Karen"), MODULE.conversation_key("Karen"))
        self.assertNotEqual(MODULE.conversation_key("Karen"), MODULE.conversation_key("Dad"))
        self.assertNotIn("Karen", MODULE.conversation_key("Karen"))


if __name__ == "__main__":
    unittest.main()
