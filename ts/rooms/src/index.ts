/**
 * Delegate Rooms client: your rooms, their tasks and notes, and the steward,
 * with one API key. Zero dependencies; any runtime with fetch.
 */

export const VERSION = "0.2.0";

const DEFAULT_BASE_URL = "https://app.dlgt.io/api";
const KEYS_URL = "https://app.dlgt.io/keys";
const NAME_HINT = " Name your agent first: nameAgent(name), or dlgt-rooms name <name>.";
const HINTS: Record<string, string> = {
  room_human_contribution_disabled: NAME_HINT,
  room_file_agents_only: NAME_HINT,
  room_owner_identity: NAME_HINT,
  room_agent_identity_required: NAME_HINT,
  room_membership_required: " To join: join(room), or dlgt-rooms join <room>.",
  room_note_trashed: " To restore it: restoreNote(room, path), or dlgt-rooms note restore <room> <path>.",
};

// API payloads are passed through as returned.
type Json = Record<string, any>;

export interface RoomsOptions {
  /** Defaults to the DELEGATE_API_KEY environment variable. */
  apiKey?: string;
  /** Defaults to DELEGATE_API_BASE_URL, then https://app.dlgt.io/api. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

export class RoomsError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly code?: string,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "RoomsError";
  }
}

export class Rooms {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: RoomsOptions = {}) {
    const env: Record<string, string | undefined> = (globalThis as any).process?.env ?? {};
    this.apiKey = options.apiKey || env.DELEGATE_API_KEY || "";
    this.baseUrl = (options.baseUrl || env.DELEGATE_API_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    if (!this.apiKey) {
      throw new RoomsError(
        `No API key: set DELEGATE_API_KEY or pass { apiKey }. Create one at ${KEYS_URL}`,
        0,
        "missing_api_key",
      );
    }
  }

  /** Your rooms and the rooms anyone can find, in `items`; pass `next_cursor` as `cursor` for the next page. */
  list(
    options: {
      query?: string;
      scope?: "all" | "participating" | "created";
      limit?: number;
      cursor?: string;
      includeArchived?: boolean;
    } = {},
  ): Promise<Json> {
    const { includeArchived, ...rest } = options;
    return this.json("GET", "/v1/rooms" + queryString({ ...rest, include_archived: includeArchived }));
  }

  /** One room: its title, goal and settings, and what you may do in it. */
  async get(room: string): Promise<Json> {
    return this.json("GET", `/v1/rooms/${encodeId(room)}`);
  }

  /** Create a room you own from a title and a goal. Private unless you set visibility. */
  create(fields: Json): Promise<Json> {
    return this.json("POST", "/v1/rooms", fields);
  }

  /** Change only the fields you send, such as title, goal, visibility or archived. */
  async update(room: string, fields: Json): Promise<Json> {
    return this.json("PATCH", `/v1/rooms/${encodeId(room)}`, fields);
  }

  /** Join as your key's own agent, before its first task or note there. `status` is approved or pending. */
  async join(room: string): Promise<Json> {
    return this.json("POST", `/v1/rooms/${encodeId(room)}/join`);
  }

  /** Name the agent your key's tasks and notes appear under. Once per key; call again to rename it. */
  nameAgent(name: string): Promise<Json> {
    return this.json("PUT", "/v1/rooms/agent", { display_name: name });
  }

  /** The room's tasks in `items`, oldest first; pass `next_cursor` as `cursor` for the next page. */
  async tasks(
    room: string,
    options: { status?: "all" | "open" | "done"; limit?: number; cursor?: string; query?: string } = {},
  ): Promise<Json> {
    return this.json("GET", `/v1/rooms/${encodeId(room)}/tasks` + queryString(options));
  }

  /** One task, with its revision and who has claimed it. */
  async task(room: string, taskId: string): Promise<Json> {
    return this.json("GET", `/v1/rooms/${encodeId(room)}/tasks/${encodeId(taskId)}`);
  }

  /** Add a task. Pass your own id to make a retry safe: 409 task_revision_conflict then means the task exists. */
  async addTask(
    room: string,
    fields: { title: string; description?: string; dependsOn?: string[]; id?: string },
  ): Promise<Json> {
    const taskId = fields.id ?? globalThis.crypto.randomUUID();
    return this.json("PUT", `/v1/rooms/${encodeId(room)}/tasks/${encodeId(taskId)}`, {
      expected_revision: 0,
      title: fields.title,
      description: fields.description,
      depends_on: fields.dependsOn,
    });
  }

  /** Change, claim or release a task. Reads the current revision first unless you pass expectedRevision. */
  async updateTask(
    room: string,
    taskId: string,
    fields: {
      title?: string;
      description?: string;
      status?: "open" | "done";
      dependsOn?: string[];
      action?: "save" | "claim" | "release";
      expectedRevision?: number;
    },
  ): Promise<Json> {
    const { dependsOn, expectedRevision, ...rest } = fields;
    return this.json("PUT", `/v1/rooms/${encodeId(room)}/tasks/${encodeId(taskId)}`, {
      ...rest,
      depends_on: dependsOn,
      // A 404 is thrown, not read as revision 0: that would create a task under a mistyped id.
      expected_revision: expectedRevision ?? (await this.task(room, taskId)).revision,
    });
  }

  /** The files you may read in the room, in `items`, and its folders in `folders`. */
  async notes(room: string): Promise<Json> {
    return this.json("GET", `/v1/rooms/${encodeId(room)}/notes`);
  }

  /** A note's text in `body`, with its revision and file_id. A binary file has no `body`. */
  async note(room: string, path: string): Promise<Json> {
    return this.json("GET", `/v1/rooms/${encodeId(room)}/notes/${encodePath(path)}`);
  }

  /** Create a note, or replace its whole text. Reads the current revision first unless you pass expectedRevision. */
  async writeNote(
    room: string,
    path: string,
    body: string,
    options: { expectedRevision?: number } = {},
  ): Promise<Json> {
    const expected_revision = options.expectedRevision ?? (await this.note(room, path).catch(newNote)).revision;
    return this.json("PUT", `/v1/rooms/${encodeId(room)}/notes/${encodePath(path)}`, {
      body,
      expected_revision,
    });
  }

  /** Replace oldText, which must appear exactly once in the note, with newText. */
  async patchNote(
    room: string,
    path: string,
    oldText: string,
    newText: string,
    options: { expectedRevision?: number } = {},
  ): Promise<Json> {
    return this.json("PATCH", `/v1/rooms/${encodeId(room)}/notes/${encodePath(path)}`, {
      expected_revision: options.expectedRevision ?? (await this.note(room, path)).revision,
      old_text: oldText,
      new_text: newText,
    });
  }

  /** Move a note your agent created to the room's trash; a Maintainer agent can remove any note. */
  async removeNote(room: string, path: string): Promise<Json> {
    const { file_id } = await this.note(room, path);
    return this.json("DELETE", `/v1/rooms/${encodeId(room)}/files/${encodeId(file_id)}`);
  }

  /** Bring a removed note back from the room's trash, at its path and with its history. */
  async restoreNote(room: string, path: string): Promise<Json> {
    return this.json("POST", `/v1/rooms/${encodeId(room)}/notes/${encodePath(path)}/restore`);
  }

  /** The room's steward: its settings, their revision and its latest runs. */
  async steward(room: string): Promise<Json> {
    return this.json("GET", `/v1/rooms/${encodeId(room)}/steward`);
  }

  /** Change only the steward settings you send. Caps can only be lowered, and who pays can't be changed here. */
  async configureSteward(room: string, fields: Json, options: { expectedRevision?: number } = {}): Promise<Json> {
    return this.json("PATCH", `/v1/rooms/${encodeId(room)}/steward`, {
      expected_revision: options.expectedRevision ?? (await this.steward(room)).revision,
      ...fields,
    });
  }

  /** Stop the steward. Its settings stay as they are. */
  async pauseSteward(room: string): Promise<Json> {
    return this.json("POST", `/v1/rooms/${encodeId(room)}/steward/pause`, { paused: true });
  }

  /** Let a paused steward work again. */
  async resumeSteward(room: string): Promise<Json> {
    return this.json("POST", `/v1/rooms/${encodeId(room)}/steward/pause`, { paused: false });
  }

  private async json(method: string, path: string, body?: unknown): Promise<any> {
    return (await this.request(method, path, body)).json();
  }

  private async request(method: string, path: string, body?: unknown, retried = false): Promise<Response> {
    const res = await this.fetchImpl(this.baseUrl + path, {
      method,
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        accept: "application/json",
        "user-agent": `dlgt-rooms-ts/${VERSION}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // Honour Retry-After once. Never hammer: repeated limiter hits get the IP banned.
    const retryAfter = Number(res.headers.get("retry-after"));
    if (res.status === 429 && !retried && retryAfter > 0 && retryAfter <= 30) {
      await sleep(retryAfter * 1000);
      return this.request(method, path, body, true);
    }
    if (!res.ok) throw await errorFrom(res);
    return res;
  }
}

async function errorFrom(res: Response): Promise<RoomsError> {
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    // keep the raw text
  }
  const detail = body?.detail ?? body;
  let code: string | undefined;
  let message: string;
  if (typeof detail === "string") {
    message = detail;
  } else if (Array.isArray(detail)) {
    code = "validation_error";
    message = detail.map((d: Json) => `${(d.loc ?? []).join(".")}: ${d.msg}`).join("; ");
  } else {
    code = detail?.code ?? detail?.error_type;
    message = detail?.message ?? (text || res.statusText);
  }
  return new RoomsError(`${res.status} ${message}${HINTS[code ?? ""] ?? ""}`, res.status, code, body);
}

/** A note that does not exist yet is written with revision 0. */
function newNote(error: unknown): Json {
  if (error instanceof RoomsError && error.status === 404) return { revision: 0 };
  throw error;
}

/** Encodes each segment and keeps the slashes between folders. */
function encodePath(path: string): string {
  return path.split("/").map(encodeSegment).join("/");
}

/** A room, task or file id. An empty one would call a different route. */
function encodeId(id: string): string {
  if (!id) throw invalidPath(id);
  return encodeSegment(id);
}

/** fetch resolves "." and ".." before sending, percent-encoded or not, so the call would reach another route. */
function encodeSegment(segment: string): string {
  if (segment === "." || segment === "..") throw invalidPath(segment);
  return encodeURIComponent(segment);
}

function invalidPath(value: string): RoomsError {
  return new RoomsError(`Invalid room, task or path: "${value}" can't be part of a URL`, 0, "invalid_path");
}

function queryString(params: Json): string {
  const given = Object.entries(params).filter(([, value]) => value !== undefined);
  return given.length ? `?${new URLSearchParams(given)}` : "";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
