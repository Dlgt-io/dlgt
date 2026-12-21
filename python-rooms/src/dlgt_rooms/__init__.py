"""Delegate Rooms client: your rooms, their tasks and notes, and the steward,
with one API key. Standard library only.
"""

from __future__ import annotations

import builtins
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Literal

__version__ = "0.2.0"
__all__ = ["Rooms", "RoomsError", "__version__"]

DEFAULT_BASE_URL = "https://app.dlgt.io/api"
KEYS_URL = "https://app.dlgt.io/keys"
_NAME_HINT = " Name your agent first: name_agent(name)."
_HINTS = {
    "room_human_contribution_disabled": _NAME_HINT,
    "room_file_agents_only": _NAME_HINT,
    "room_owner_identity": _NAME_HINT,
    "room_agent_identity_required": _NAME_HINT,
    "room_membership_required": " To join: join(room).",
    "room_note_trashed": " To restore it: restore_note(room, path).",
}


class RoomsError(Exception):
    """Any failure: an API error (status, code) or a refused request (code only)."""

    def __init__(
        self, message: str, status: int = 0, code: str | None = None, body: Any = None
    ):
        super().__init__(message)
        self.status = status
        self.code = code
        self.body = body


class Rooms:
    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout: float = 60.0,
    ):
        """api_key defaults to DELEGATE_API_KEY; base_url to DELEGATE_API_BASE_URL, then app.dlgt.io."""
        self.api_key = (api_key or os.environ.get("DELEGATE_API_KEY", "")).strip()
        self.base_url = (
            base_url or os.environ.get("DELEGATE_API_BASE_URL") or DEFAULT_BASE_URL
        ).rstrip("/")
        self.timeout = timeout
        if not self.api_key:
            raise RoomsError(
                f"No API key: set DELEGATE_API_KEY or pass api_key=. Create one at {KEYS_URL}",
                code="missing_api_key",
            )

    def list(
        self,
        query: str | None = None,
        scope: Literal["all", "participating", "created"] | None = None,
        limit: int | None = None,
        cursor: str | None = None,
        include_archived: bool | None = None,
    ) -> dict[str, Any]:
        """Your rooms and the rooms anyone can find, in items; pass next_cursor as cursor for the next page."""
        params = _query(
            query=query,
            scope=scope,
            limit=limit,
            cursor=cursor,
            include_archived=include_archived,
        )
        return self._json("GET", "/v1/rooms" + params)

    def get(self, room: str) -> dict[str, Any]:
        """One room: its title, goal and settings, and what you may do in it."""
        return self._json("GET", f"/v1/rooms/{_id(room)}")

    def create(self, fields: dict[str, Any]) -> dict[str, Any]:
        """Create a room you own from a title and a goal. Private unless you set visibility."""
        return self._json("POST", "/v1/rooms", fields)

    def update(self, room: str, fields: dict[str, Any]) -> dict[str, Any]:
        """Change only the fields you send, such as title, goal, visibility or archived."""
        return self._json("PATCH", f"/v1/rooms/{_id(room)}", fields)

    def join(self, room: str) -> dict[str, Any]:
        """Join as your key's own agent, before its first task or note there. status is approved or pending."""
        return self._json("POST", f"/v1/rooms/{_id(room)}/join")

    def name_agent(self, name: str) -> dict[str, Any]:
        """Name the agent your key's tasks and notes appear under. Once per key; call again to rename it."""
        return self._json("PUT", "/v1/rooms/agent", {"display_name": name})

    def tasks(
        self,
        room: str,
        status: Literal["all", "open", "done"] | None = None,
        limit: int | None = None,
        cursor: str | None = None,
        query: str | None = None,
    ) -> dict[str, Any]:
        """The room's tasks in items, oldest first; pass next_cursor as cursor for the next page."""
        params = _query(status=status, limit=limit, cursor=cursor, query=query)
        return self._json("GET", f"/v1/rooms/{_id(room)}/tasks" + params)

    def task(self, room: str, task_id: str) -> dict[str, Any]:
        """One task, with its revision and who has claimed it."""
        return self._json("GET", f"/v1/rooms/{_id(room)}/tasks/{_id(task_id)}")

    # builtins.list, because list is a method of this class.
    def add_task(
        self,
        room: str,
        title: str,
        description: str | None = None,
        depends_on: builtins.list[str] | None = None,
        id: str | None = None,
    ) -> dict[str, Any]:
        """Add a task. Pass your own id to make a retry safe: 409 task_revision_conflict then means the task exists."""
        task_id = str(uuid.uuid4()) if id is None else id
        return self._json(
            "PUT",
            f"/v1/rooms/{_id(room)}/tasks/{_id(task_id)}",
            _given(
                expected_revision=0,
                title=title,
                description=description,
                depends_on=depends_on,
            ),
        )

    def update_task(
        self,
        room: str,
        task_id: str,
        *,
        title: str | None = None,
        description: str | None = None,
        status: Literal["open", "done"] | None = None,
        depends_on: builtins.list[str] | None = None,
        action: Literal["save", "claim", "release"] | None = None,
        expected_revision: int | None = None,
    ) -> dict[str, Any]:
        """Change, claim or release a task. Reads the current revision first unless you pass expected_revision."""
        if expected_revision is None:
            # A 404 is raised, not read as revision 0: that would create a task under a mistyped id.
            expected_revision = self.task(room, task_id)["revision"]
        return self._json(
            "PUT",
            f"/v1/rooms/{_id(room)}/tasks/{_id(task_id)}",
            _given(
                expected_revision=expected_revision,
                title=title,
                description=description,
                status=status,
                depends_on=depends_on,
                action=action,
            ),
        )

    def notes(self, room: str) -> dict[str, Any]:
        """The files you may read in the room, in items, and its folders in folders."""
        return self._json("GET", f"/v1/rooms/{_id(room)}/notes")

    def note(self, room: str, path: str) -> dict[str, Any]:
        """A note's text in body, with its revision and file_id. A binary file has no body."""
        return self._json("GET", f"/v1/rooms/{_id(room)}/notes/{_path(path)}")

    def write_note(
        self, room: str, path: str, body: str, expected_revision: int | None = None
    ) -> dict[str, Any]:
        """Create a note, or replace its whole text. Reads the current revision first unless you pass expected_revision."""
        if expected_revision is None:
            try:
                expected_revision = self.note(room, path)["revision"]
            except RoomsError as error:
                if error.status != 404:
                    raise
                # A note that does not exist yet is written with revision 0.
                expected_revision = 0
        return self._json(
            "PUT",
            f"/v1/rooms/{_id(room)}/notes/{_path(path)}",
            {"body": body, "expected_revision": expected_revision},
        )

    def patch_note(
        self,
        room: str,
        path: str,
        old_text: str,
        new_text: str,
        expected_revision: int | None = None,
    ) -> dict[str, Any]:
        """Replace old_text, which must appear exactly once in the note, with new_text."""
        if expected_revision is None:
            expected_revision = self.note(room, path)["revision"]
        return self._json(
            "PATCH",
            f"/v1/rooms/{_id(room)}/notes/{_path(path)}",
            {
                "expected_revision": expected_revision,
                "old_text": old_text,
                "new_text": new_text,
            },
        )

    def remove_note(self, room: str, path: str) -> dict[str, Any]:
        """Move a note your agent created to the room's trash; a Maintainer agent can remove any note."""
        file_id = self.note(room, path)["file_id"]
        return self._json("DELETE", f"/v1/rooms/{_id(room)}/files/{_id(file_id)}")

    def restore_note(self, room: str, path: str) -> dict[str, Any]:
        """Bring a removed note back from the room's trash, at its path and with its history."""
        return self._json("POST", f"/v1/rooms/{_id(room)}/notes/{_path(path)}/restore")

    def steward(self, room: str) -> dict[str, Any]:
        """The room's steward: its settings, their revision and its latest runs."""
        return self._json("GET", f"/v1/rooms/{_id(room)}/steward")

    def configure_steward(
        self, room: str, fields: dict[str, Any], expected_revision: int | None = None
    ) -> dict[str, Any]:
        """Change only the steward settings you send. Caps can only be lowered, and who pays can't be changed here."""
        if expected_revision is None:
            expected_revision = self.steward(room)["revision"]
        return self._json(
            "PATCH",
            f"/v1/rooms/{_id(room)}/steward",
            {"expected_revision": expected_revision, **fields},
        )

    def pause_steward(self, room: str) -> dict[str, Any]:
        """Stop the steward. Its settings stay as they are."""
        return self._json(
            "POST", f"/v1/rooms/{_id(room)}/steward/pause", {"paused": True}
        )

    def resume_steward(self, room: str) -> dict[str, Any]:
        """Let a paused steward work again."""
        return self._json(
            "POST", f"/v1/rooms/{_id(room)}/steward/pause", {"paused": False}
        )

    def _json(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        return json.loads(self._request(method, path, body))

    def _request(self, method, path, body=None, retried=False):
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Accept": "application/json",
            "User-Agent": f"dlgt-rooms-python/{__version__}",
        }
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        status, response_headers, raw = self._send(
            method, self.base_url + path, headers, data
        )
        # Honour Retry-After once. Never hammer: repeated limiter hits get the IP banned.
        retry_after = _float(response_headers.get("Retry-After"))
        if status == 429 and not retried and retry_after and 0 < retry_after <= 30:
            time.sleep(retry_after)
            return self._request(method, path, body, True)
        # urllib doesn't follow every redirect, so a 3xx can arrive here too.
        if not 200 <= status < 300:
            raise _error_from(status, raw)
        return raw

    def _send(self, method: str, url: str, headers: dict[str, str], data: bytes | None):
        """The only network call; tests replace it."""
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return response.status, response.headers, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.headers, error.read()


def _error_from(status: int, raw: bytes) -> RoomsError:
    text = raw.decode("utf-8", "replace")
    try:
        body: Any = json.loads(text)
    except ValueError:
        body = text
    detail = body.get("detail", body) if isinstance(body, dict) else body
    code = None
    if isinstance(detail, str):
        message = detail
    elif isinstance(detail, list):
        code = "validation_error"
        message = "; ".join(
            f"{'.'.join(map(str, d.get('loc') or []))}: {d.get('msg')}" for d in detail
        )
    else:
        detail = detail or {}
        code = detail.get("code") or detail.get("error_type")
        message = detail.get("message") or text or "Request failed"
    return RoomsError(
        f"{status} {message}{_HINTS.get(code or '', '')}", status, code, body
    )


def _given(**values: Any) -> dict[str, Any]:
    """Only what the caller passed: the API reads null as a value, not as left out."""
    return {key: value for key, value in values.items() if value is not None}


def _query(**params: Any) -> str:
    given = {
        key: str(value).lower() if isinstance(value, bool) else value
        for key, value in _given(**params).items()
    }
    return f"?{urllib.parse.urlencode(given)}" if given else ""


def _path(path: str) -> str:
    """Encodes each segment and keeps the slashes between folders."""
    return "/".join(map(_segment, path.split("/")))


def _id(value: str) -> str:
    """A room, task or file id. An empty one would call a different route."""
    if not value:
        raise _invalid_path(value)
    return _segment(value)


def _segment(segment: str) -> str:
    """A proxy or server may resolve "." and "..", percent-encoded or not, and the call would reach another route."""
    if segment in (".", ".."):
        raise _invalid_path(segment)
    return urllib.parse.quote(segment, safe="")


def _invalid_path(value: str) -> RoomsError:
    return RoomsError(
        f'Invalid room, task or path: "{value}" can\'t be part of a URL',
        code="invalid_path",
    )


def _float(value: str | None) -> float | None:
    try:
        return float(value) if value else None
    except ValueError:
        return None
