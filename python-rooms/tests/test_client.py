import json
import os
import sys
import unittest
import urllib.parse
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dlgt_rooms import Rooms, RoomsError, __version__  # noqa: E402


def reply(payload, status=200, headers=None):
    return status, headers or {}, json.dumps(payload).encode()


class FakeApi(Rooms):
    """Routes "METHOD /path" to a payload, or to fn(body) -> (status, headers, bytes); records calls."""

    def __init__(self, routes):
        super().__init__(api_key="dlg_test", base_url="https://x.test/api")
        self.routes = routes
        self.calls = []

    def _send(self, method, url, headers, data):
        parts = urllib.parse.urlsplit(url)
        key = f"{method} {parts.path.removeprefix('/api')}"
        body = json.loads(data) if data else None
        self.calls.append(
            {"key": key, "query": parts.query, "body": body, "headers": headers}
        )
        route = self.routes.get(key)
        if route is None:
            return reply({"detail": f"no route {key}"}, 404)
        return route(body) if callable(route) else reply(route)

    def sent(self, key):
        return next((call["body"] for call in self.calls if call["key"] == key), None)

    def keys(self):
        return [call["key"] for call in self.calls]


class RoomsTest(unittest.TestCase):
    def test_list_sends_query_scope_and_limit_as_a_query_string(self):
        api = FakeApi({"GET /v1/rooms": {"items": [{"id": "r1"}], "next_cursor": None}})
        page = api.list(query="Q1 plan", scope="created", limit=5)

        self.assertEqual(page, {"items": [{"id": "r1"}], "next_cursor": None})
        self.assertEqual(api.calls[0]["query"], "query=Q1+plan&scope=created&limit=5")
        headers = api.calls[0]["headers"]
        self.assertEqual(headers["Authorization"], "Bearer dlg_test")
        self.assertEqual(headers["User-Agent"], f"dlgt-rooms-python/{__version__}")

        api.list(cursor="c1", include_archived=True)
        self.assertEqual(api.calls[1]["query"], "cursor=c1&include_archived=true")
        api.list()
        self.assertEqual(api.calls[2]["query"], "")

    def test_create_update_and_join_send_the_fields_as_they_are(self):
        api = FakeApi(
            {
                "POST /v1/rooms": {"id": "r1"},
                "PATCH /v1/rooms/r1": {"id": "r1", "title": "New"},
                "POST /v1/rooms/r1/join": {"status": "approved"},
            }
        )
        fields = {
            "title": "Plan",
            "goal": "Ship",
            "audience_permissions": {"users": []},
        }
        changes = {"title": "New", "archived": False, "instructions": None}
        self.assertEqual(api.create(fields), {"id": "r1"})
        self.assertEqual(api.update("r1", changes), {"id": "r1", "title": "New"})
        self.assertEqual(api.join("r1"), {"status": "approved"})

        self.assertEqual(api.sent("POST /v1/rooms"), fields)
        self.assertEqual(api.sent("PATCH /v1/rooms/r1"), changes)
        self.assertIsNone(api.sent("POST /v1/rooms/r1/join"))

    def test_add_task_makes_an_id_and_sends_expected_revision_0(self):
        api = FakeApi({"PUT /v1/rooms/r1/tasks/t9": {"id": "t9"}})
        with self.assertRaises(RoomsError):  # no route for a random id
            api.add_task("r1", "Write it", depends_on=["t1"])
        self.assertRegex(api.keys()[0], r"^PUT /v1/rooms/r1/tasks/[0-9a-f-]{36}$")
        self.assertEqual(
            api.calls[0]["body"],
            {"expected_revision": 0, "title": "Write it", "depends_on": ["t1"]},
        )

        added = api.add_task("r1", "Mine", description="More", id="t9")
        self.assertEqual(added, {"id": "t9"})
        self.assertEqual(
            api.calls[1]["body"],
            {"expected_revision": 0, "title": "Mine", "description": "More"},
        )

    def test_update_task_reads_the_revision_when_none_is_given(self):
        api = FakeApi(
            {
                "GET /v1/rooms/r1/tasks/t1": {"id": "t1", "revision": 4},
                "PUT /v1/rooms/r1/tasks/t1": {"id": "t1", "revision": 5},
            }
        )
        done = api.update_task("r1", "t1", status="done")
        self.assertEqual(done, {"id": "t1", "revision": 5})
        self.assertEqual(
            api.keys(), ["GET /v1/rooms/r1/tasks/t1", "PUT /v1/rooms/r1/tasks/t1"]
        )
        self.assertEqual(
            api.calls[1]["body"], {"expected_revision": 4, "status": "done"}
        )

        api.update_task("r1", "t1", action="claim", expected_revision=7)
        self.assertEqual(len(api.calls), 3)
        self.assertEqual(
            api.calls[2]["body"], {"expected_revision": 7, "action": "claim"}
        )

        # A mistyped id must not create a task.
        with self.assertRaises(RoomsError) as caught:
            api.update_task("r1", "typo", title="New title")
        self.assertEqual(caught.exception.status, 404)
        self.assertEqual(api.keys()[3:], ["GET /v1/rooms/r1/tasks/typo"])

    def test_write_note_sends_revision_0_for_a_note_that_does_not_exist(self):
        api = FakeApi(
            {"PUT /v1/rooms/r1/notes/plan.md": {"path": "plan.md", "revision": 1}}
        )
        written = api.write_note("r1", "plan.md", "# Plan")
        self.assertEqual(written, {"path": "plan.md", "revision": 1})
        self.assertEqual(
            api.keys(),
            ["GET /v1/rooms/r1/notes/plan.md", "PUT /v1/rooms/r1/notes/plan.md"],
        )
        self.assertEqual(
            api.calls[1]["body"], {"body": "# Plan", "expected_revision": 0}
        )

        api.write_note("r1", "plan.md", "# Plan 2", expected_revision=0)
        self.assertEqual(len(api.calls), 3)

        refused = FakeApi(
            {"GET /v1/rooms/r1/notes/plan.md": lambda _: reply({"detail": "No"}, 403)}
        )
        with self.assertRaises(RoomsError) as caught:
            refused.write_note("r1", "plan.md", "x")
        self.assertEqual(caught.exception.status, 403)
        self.assertEqual(len(refused.calls), 1)

    def test_write_note_passes_a_conflict_on_and_sends_nothing_more(self):
        detail = {"code": "note_revision_conflict", "message": "The note changed."}
        api = FakeApi(
            {
                "GET /v1/rooms/r1/notes/plan.md": {"revision": 2},
                "PUT /v1/rooms/r1/notes/plan.md": lambda _: reply(
                    {"detail": detail}, 409
                ),
            }
        )
        with self.assertRaises(RoomsError) as caught:
            api.write_note("r1", "plan.md", "# Plan")
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(caught.exception.code, "note_revision_conflict")
        self.assertEqual(len(api.calls), 2)
        self.assertEqual(api.calls[1]["body"]["expected_revision"], 2)

    def test_patch_note_sends_old_text_and_new_text_with_the_revision_read(self):
        api = FakeApi(
            {
                "GET /v1/rooms/r1/notes/plan.md": {"revision": 2},
                "PATCH /v1/rooms/r1/notes/plan.md": {"revision": 3},
            }
        )
        patched = api.patch_note("r1", "plan.md", "draft", "final")
        self.assertEqual(patched, {"revision": 3})
        self.assertEqual(
            api.calls[1]["body"],
            {"expected_revision": 2, "old_text": "draft", "new_text": "final"},
        )

        api.patch_note("r1", "plan.md", "a", "", expected_revision=3)
        self.assertEqual(len(api.calls), 3)
        self.assertEqual(
            api.calls[2]["body"],
            {"expected_revision": 3, "old_text": "a", "new_text": ""},
        )

        with self.assertRaises(RoomsError) as caught:
            api.patch_note("r1", "missing.md", "a", "b")
        self.assertEqual(caught.exception.status, 404)
        self.assertEqual(api.keys()[3:], ["GET /v1/rooms/r1/notes/missing.md"])

    def test_remove_note_reads_the_file_id_then_deletes_the_file(self):
        api = FakeApi(
            {
                "GET /v1/rooms/r1/notes/plan.md": {"file_id": "f1", "revision": 2},
                "DELETE /v1/rooms/r1/files/f1": {"items": [{"path": "plan.md"}]},
            }
        )
        removed = api.remove_note("r1", "plan.md")
        self.assertEqual(removed, {"items": [{"path": "plan.md"}]})
        self.assertEqual(
            api.keys(),
            ["GET /v1/rooms/r1/notes/plan.md", "DELETE /v1/rooms/r1/files/f1"],
        )

    def test_restore_note_brings_a_removed_note_back_by_its_path(self):
        key = "POST /v1/rooms/r1/notes/plans/Q1%20notes.md/restore"
        api = FakeApi({key: {"path": "plans/Q1 notes.md", "undeleted": True}})
        restored = api.restore_note("r1", "plans/Q1 notes.md")
        self.assertEqual(restored, {"path": "plans/Q1 notes.md", "undeleted": True})
        self.assertEqual(api.keys(), [key])
        self.assertIsNone(api.sent(key))

    def test_a_note_path_keeps_its_slashes_and_encodes_each_segment(self):
        key = "GET /v1/rooms/r1/notes/plans/Q1%20notes%232%3F.md"
        api = FakeApi({key: {"path": "plans/Q1 notes#2?.md"}})
        note = api.note("r1", "plans/Q1 notes#2?.md")
        self.assertEqual(note, {"path": "plans/Q1 notes#2?.md"})
        self.assertEqual(api.keys(), [key])
        self.assertEqual(api.calls[0]["query"], "")

    def test_a_value_that_would_leave_its_place_in_the_url_is_refused_before_any_request(
        self,
    ):
        api = FakeApi({})
        for call in (
            lambda: api.note("r1", "../steward"),
            lambda: api.write_note("r1", "../../r2/notes/plan.md", "x"),
            lambda: api.note("r1", "a/./b.md"),
            lambda: api.get(".."),
            lambda: api.get(""),
            lambda: api.task("r1", ".."),
            lambda: api.update_task("r1", "", status="done", expected_revision=1),
            lambda: api.tasks(""),
        ):
            with self.assertRaises(RoomsError) as caught:
                call()
            self.assertEqual(caught.exception.code, "invalid_path")
            self.assertEqual(caught.exception.status, 0)
        self.assertEqual(api.calls, [])
        with self.assertRaises(RoomsError) as caught:
            api.get("..")
        self.assertEqual(
            str(caught.exception),
            'Invalid room, task or path: ".." can\'t be part of a URL',
        )

        dots = FakeApi(
            {
                "GET /v1/rooms/r1/notes/..notes.md": {"revision": 1},
                "GET /v1/rooms/r1/notes/a/v1..2.md": {"revision": 2},
            }
        )
        self.assertEqual(dots.note("r1", "..notes.md"), {"revision": 1})
        self.assertEqual(dots.note("r1", "a/v1..2.md"), {"revision": 2})

    def test_configure_steward_reads_the_revision_and_sends_only_the_fields(self):
        settings = {"enabled": True, "interval_minutes": 60}
        api = FakeApi(
            {
                "GET /v1/rooms/r1/steward": {"revision": 3, "settings": settings},
                "PATCH /v1/rooms/r1/steward": {"revision": 4},
            }
        )
        self.assertEqual(
            api.configure_steward("r1", {"enabled": False}), {"revision": 4}
        )
        self.assertEqual(
            api.calls[1]["body"], {"expected_revision": 3, "enabled": False}
        )

        api.configure_steward("r1", {"enabled": True}, expected_revision=4)
        self.assertEqual(len(api.calls), 3)
        self.assertEqual(
            api.calls[2]["body"], {"expected_revision": 4, "enabled": True}
        )

    def test_pause_steward_and_resume_steward_send_paused_true_and_false(self):
        api = FakeApi({"POST /v1/rooms/r1/steward/pause": {"revision": 4}})
        self.assertEqual(api.pause_steward("r1"), {"revision": 4})
        api.resume_steward("r1")
        self.assertEqual(
            [call["body"] for call in api.calls], [{"paused": True}, {"paused": False}]
        )

    def test_name_agent_names_the_keys_agent(self):
        named = {"agent_id": "a1", "display_name": "Atlas", "created": True}
        api = FakeApi({"PUT /v1/rooms/agent": named})
        self.assertEqual(api.name_agent("Atlas"), named)
        self.assertEqual(api.sent("PUT /v1/rooms/agent"), {"display_name": "Atlas"})

    def test_errors_carry_status_and_code(self):
        detail = {
            "code": "api_key_scope_denied",
            "message": "Missing scopes: rooms:write",
        }
        api = FakeApi({"POST /v1/rooms": lambda _: reply({"detail": detail}, 403)})
        with self.assertRaises(RoomsError) as caught:
            api.create({"title": "Plan", "goal": "Ship"})
        self.assertEqual(caught.exception.status, 403)
        self.assertEqual(caught.exception.code, "api_key_scope_denied")
        self.assertEqual(str(caught.exception), "403 Missing scopes: rooms:write")
        self.assertEqual(caught.exception.body, {"detail": detail})

    def test_a_refusal_that_a_call_can_settle_names_the_call(self):
        def message_for(code):
            detail = {"code": code, "message": "Refused."}
            api = FakeApi(
                {"POST /v1/rooms/r1/join": lambda _: reply({"detail": detail}, 403)}
            )
            with self.assertRaises(RoomsError) as caught:
                api.join("r1")
            return str(caught.exception)

        for code in (
            "room_human_contribution_disabled",
            "room_file_agents_only",
            "room_owner_identity",
            "room_agent_identity_required",
        ):
            self.assertEqual(
                message_for(code),
                "403 Refused. Name your agent first: name_agent(name).",
            )
        self.assertEqual(
            message_for("room_membership_required"),
            "403 Refused. To join: join(room).",
        )
        self.assertEqual(
            message_for("room_note_trashed"),
            "403 Refused. To restore it: restore_note(room, path).",
        )
        self.assertEqual(message_for("room_api_permission_required"), "403 Refused.")

    @mock.patch.dict(os.environ)
    def test_no_key_raises_missing_api_key_before_any_request(self):
        os.environ.pop("DELEGATE_API_KEY", None)
        with mock.patch.object(Rooms, "_send") as send:
            with self.assertRaises(RoomsError) as caught:
                Rooms()
        self.assertEqual(caught.exception.code, "missing_api_key")
        self.assertIn("app.dlgt.io/keys", str(caught.exception))
        send.assert_not_called()

    @mock.patch.dict(os.environ)
    def test_whitespace_around_the_key_is_dropped_and_a_blank_key_is_none(self):
        # urllib quotes a key with a newline in its error, so in people's logs.
        self.assertEqual(Rooms(api_key=" dlg_test\r\n").api_key, "dlg_test")
        os.environ["DELEGATE_API_KEY"] = "dlg_env\n"
        self.assertEqual(Rooms().api_key, "dlg_env")
        os.environ["DELEGATE_API_KEY"] = " \n"
        for blank in (None, " \n"):
            with self.assertRaises(RoomsError) as caught:
                Rooms(api_key=blank)
            self.assertEqual(caught.exception.code, "missing_api_key")


if __name__ == "__main__":
    unittest.main()
