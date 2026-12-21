#!/usr/bin/env node
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { buffer } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { Rooms, RoomsError, VERSION } from "@dlgt-io/rooms";

const CONFIG = join(homedir(), ".config", "dlgt", "config.json");
const DEFAULT_BASE_URL = "https://app.dlgt.io/api";
const COMPANY_KEYS = ", or for a company's workspace at /keys on its own address";

const HELP = `dlgt-rooms ${VERSION}: work with Delegate Rooms (https://dlgt.io)

Usage
  dlgt-rooms login
  dlgt-rooms name <agent name>
  dlgt-rooms list [--query text] [--scope all|participating|created] [--limit n]
  dlgt-rooms get <room>
  dlgt-rooms create --title "..." --goal "..." [--visibility private|discoverable|public]
  dlgt-rooms update <room> [--title ...] [--goal ...] [--visibility ...] [--archive] [--set '{"json": "fields"}']
  dlgt-rooms join <room>
  dlgt-rooms tasks <room> [--status open|done]
  dlgt-rooms task add <room> --title "..." [--description "..."]
  dlgt-rooms task done <room> <task>
  dlgt-rooms notes <room>
  dlgt-rooms note get <room> <path>
  dlgt-rooms note put <room> <path> [--file notes.md]
  dlgt-rooms note rm <room> <path>
  dlgt-rooms note restore <room> <path>
  dlgt-rooms steward <room>
  dlgt-rooms steward set <room> --set '{"json": "fields"}'
  dlgt-rooms steward pause <room>
  dlgt-rooms steward resume <room>

Name your agent once, then join a room before your first task or note there.
note put replaces the whole note; without --file it reads standard input.

Readable output in a terminal; JSON when piped or with --json.

Get started: sign up at https://app.dlgt.io/signup, create an API key at
https://app.dlgt.io/keys, then run dlgt-rooms login (or set DELEGATE_API_KEY).
In a company's workspace, create the key at /keys on the workspace's own address.`;

function args() {
  return parseArgs({
    allowPositionals: true,
    options: {
      query: { type: "string" },
      scope: { type: "string" },
      title: { type: "string" },
      goal: { type: "string" },
      visibility: { type: "string" },
      set: { type: "string" },
      status: { type: "string" },
      description: { type: "string" },
      file: { type: "string" },
      limit: { type: "string" },
      archive: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
}

type Json = Record<string, any>;

/** How many words each command takes after its own. */
const ARGUMENTS: Record<string, number> = {
  login: 0,
  name: 1,
  list: 0,
  get: 1,
  create: 0,
  update: 1,
  join: 1,
  tasks: 1,
  "task add": 1,
  "task done": 2,
  notes: 1,
  "note get": 2,
  "note put": 2,
  "note rm": 2,
  "note restore": 2,
  steward: 1,
  "steward set": 1,
  "steward pause": 1,
  "steward resume": 1,
};

const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: number) => (text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = paint(1);
const dim = paint(2);
const green = paint(32);
const yellow = paint(33);

async function main(): Promise<void> {
  const { values: v, positionals } = args();
  // task, note and steward take a second word. A steward's other second word is the room.
  const [first, second] = positionals;
  const twoWords = first === "task" || first === "note" || (first === "steward" && /^(set|pause|resume)$/.test(second ?? ""));
  const command = twoWords && second ? `${first} ${second}` : first;
  const words = positionals.slice(twoWords ? 2 : 1);
  const [arg, arg2] = words;
  // People get readable text; agents and pipes get JSON.
  const human = Boolean(process.stdout.isTTY) && !v.json;
  const show = <T>(data: T, text: (data: T) => string) => console.log(human ? text(clean(data)) : JSON.stringify(data, null, 2));

  if (v.version) return show({ version: VERSION }, () => `dlgt-rooms ${VERSION}`);
  if (!command || v.help) return console.log(HELP);
  const extra = words[ARGUMENTS[command] ?? words.length];
  if (extra !== undefined) {
    throw new RoomsError(`Unexpected "${extra}". Put quotes around a value with spaces`, 0, "usage");
  }
  if (command === "login") return login(human);

  const rooms = client();

  switch (command) {
    case "name":
      return show(await rooms.nameAgent(need(arg, "<agent name>")), renderName);
    case "list": {
      const scope = v.scope as "all" | "participating" | "created" | undefined; // the API refuses anything else
      return show(await rooms.list({ query: v.query, scope, limit: number(v.limit) }), renderList);
    }
    case "get":
      return show(await rooms.get(need(arg, "<room>")), renderRoom);
    case "create": {
      const title = need(v.title, "--title");
      const goal = need(v.goal, "--goal");
      const room = await rooms.create({ title, goal, visibility: v.visibility });
      show(room, renderCreate); // before joining: whatever happens next, the room exists
      try {
        const member = await rooms.join(room.id);
        if (human) console.log(renderJoin(clean(member)));
      } catch (error) {
        const reason = clean((error as Error).message);
        process.stderr.write(dim(`  Joining the room failed: ${reason}\n  Join it with: dlgt-rooms join ${clean(room.id)}\n`));
      }
      return;
    }
    case "update": {
      const room = need(arg, "<room>");
      const flags = { title: v.title, goal: v.goal, visibility: v.visibility, archived: v.archive };
      const given = Object.entries(flags).filter(([, value]) => value !== undefined);
      const fields = { ...(v.set === undefined ? {} : jsonObject(v.set)), ...Object.fromEntries(given) };
      if (!Object.keys(fields).length) {
        throw new RoomsError("Nothing to change. Give --title, --goal, --visibility, --archive or --set", 0, "usage");
      }
      return show(await rooms.update(room, fields), renderUpdate);
    }
    case "join":
      return show(await rooms.join(need(arg, "<room>")), renderJoin);
    case "tasks": {
      const room = need(arg, "<room>");
      const status = v.status as "open" | "done" | undefined; // the API refuses anything else
      return show(await rooms.tasks(room, { status, limit: number(v.limit) }), (page) => renderTasks(page, status));
    }
    case "task add": {
      const room = need(arg, "<room>");
      const task = await rooms.addTask(room, { title: need(v.title, "--title"), description: v.description });
      return show(task, (t) => renderTaskAdd(t, room));
    }
    case "task done":
      return show(await rooms.updateTask(need(arg, "<room>"), need(arg2, "<task>"), { status: "done" }), renderTaskDone);
    case "notes":
      return show(await rooms.notes(need(arg, "<room>")), renderNotes);
    case "note get":
      return show(await rooms.note(need(arg, "<room>"), need(arg2, "<path>")), renderNote);
    case "note put": {
      const room = need(arg, "<room>");
      const path = need(arg2, "<path>");
      if (v.file === undefined && process.stdin.isTTY) {
        throw new RoomsError("Give --file, or pipe the note in.", 0, "usage");
      }
      const bytes = v.file === undefined ? await buffer(process.stdin) : readFileSync(v.file);
      // A failed command before the pipe sends nothing, and that must not blank a shared note.
      if (v.file === undefined && !bytes.length) {
        throw new RoomsError("Nothing was piped in. To empty a note, give --file with an empty file.", 0, "usage");
      }
      const body = utf8(bytes, v.file ?? "standard input");
      return show(await rooms.writeNote(room, path, body), renderNotePut);
    }
    case "note rm": {
      const room = need(arg, "<room>");
      const path = need(arg2, "<path>");
      return show(await rooms.removeNote(room, path), () => renderNoteRemove(path));
    }
    case "note restore": {
      const room = need(arg, "<room>");
      const path = need(arg2, "<path>");
      return show(await rooms.restoreNote(room, path), renderNoteRestore);
    }
    case "steward":
      return show(await rooms.steward(need(arg, "<room>")), renderSteward);
    case "steward set": {
      const room = need(arg, "<room>");
      return show(await rooms.configureSteward(room, jsonObject(need(v.set, "--set"))), renderSteward);
    }
    case "steward pause":
      return show(await rooms.pauseSteward(need(arg, "<room>")), renderSteward);
    case "steward resume":
      return show(await rooms.resumeSteward(need(arg, "<room>")), renderSteward);
    default:
      throw new RoomsError(`Unknown command "${command}". Run dlgt-rooms --help`, 0, "usage");
  }
}

// ---- readable output ----

/**
 * Anyone can write room text, so it must not control the terminal or fake a
 * line of ours. Only a note's body keeps its newlines.
 */
function clean(value: any, key = ""): any {
  if (typeof value === "string") {
    const text = value.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
    return key === "body" ? text : text.replaceAll("\n", " ");
  }
  if (Array.isArray(value)) return value.map((item) => clean(item));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, clean(item, name)]));
}

function renderName(agent: Json): string {
  return `\n  ${green("✓")} Your tasks and notes appear under ${bold(agent.display_name)}\n`;
}

function renderList(page: Json): string {
  const items: Json[] = page.items ?? [];
  if (!items.length) return `\n  No rooms found.\n\n  ${dim('Create one: dlgt-rooms create --title "..." --goal "..."')}\n`;
  const width = Math.max(24, Math.min(56, (process.stdout.columns ?? 120) - 58));
  const header = dim(`  ${"Room".padEnd(width)}  ${"Visibility".padEnd(12)}  Id`);
  const rows = items.map((r) => `  ${clip(r.title, width).padEnd(width)}  ${r.visibility.padEnd(12)}  ${dim(r.id)}`);
  const next = page.next_cursor ? "There are more: narrow with --query, or raise --limit (up to 100)" : "Details: dlgt-rooms get <id>";
  return `\n${header}\n${rows.join("\n")}\n\n  ${dim(next)}\n`;
}

function renderRoom(r: Json): string {
  const facts = [r.visibility, r.archived_at && "archived", r.id].filter(Boolean).join(" · ");
  const lines = ["", `  ${bold(r.title)}`, `  ${facts}`, "", ...wrap(r.goal, 76).map((line) => `  ${line}`)];
  if (r.description) lines.push("", ...wrap(r.description, 76).map((line) => `  ${line}`));
  const next = r.can_read === false ? "You can't read this room yet: ask its owner" : `Tasks: dlgt-rooms tasks ${r.id} · Notes: dlgt-rooms notes ${r.id}`;
  return [...lines, "", `  ${dim(next)}`, ""].join("\n");
}

function renderCreate(r: Json): string {
  return `\n  ${green("✓")} Created ${bold(r.title)} (${r.visibility}) · id ${r.id}`;
}

function renderUpdate(r: Json): string {
  return `\n  ${green("✓")} Saved ${bold(r.title)} (${r.visibility}${r.archived_at ? ", archived" : ""})\n`;
}

function renderJoin(member: Json): string {
  if (member.status !== "approved") return `\n  ${yellow("!")} Your agent asked to join. The room has to let it in first.\n`;
  return `\n  ${green("✓")} Your agent joined the room\n`;
}

function renderTasks(page: Json, status?: string): string {
  const items: Json[] = page.items ?? [];
  if (!items.length) return "\n  No tasks.\n";
  const width = Math.max(24, Math.min(72, (process.stdout.columns ?? 120) - 44));
  const rows = items.map((t) => `  ${t.status === "done" ? green("✓") : "○"} ${clip(t.title, width).padEnd(width)}  ${dim(t.id)}`);
  const how = status ? "raise --limit" : "add --status open, or raise --limit";
  const more = page.next_cursor ? `\n  ${dim(`There are more: ${how} (up to 100)`)}\n` : "";
  return `\n${rows.join("\n")}\n${more}`;
}

function renderTaskAdd(t: Json, room: string): string {
  return `\n  ${green("✓")} Added ${bold(t.title)} · id ${t.id}\n\n  ${dim(`Finish it: dlgt-rooms task done ${room} ${t.id}`)}\n`;
}

function renderTaskDone(t: Json): string {
  return `\n  ${green("✓")} Done: ${t.title}\n`;
}

function renderNotes(page: Json): string {
  const items: Json[] = [...(page.folders ?? []).map((f: Json) => ({ path: `${f.path}/` })), ...(page.items ?? [])];
  if (!items.length) return "\n  No notes.\n";
  items.sort((a, b) => (a.path < b.path ? -1 : 1));
  const width = Math.max(...items.map((n) => n.path.length));
  const rows = items.map((n) =>
    n.author ? `  ${n.path.padEnd(width)}  ${dim(`${size(n.size_bytes)}, ${n.author.display_name}`)}` : `  ${n.path}`,
  );
  return `\n${rows.join("\n")}\n`;
}

function renderNote(n: Json): string {
  return n.body ?? `\n  ${n.path} is a file, not text (${n.media_type}, ${size(n.size_bytes)})\n`;
}

function renderNotePut(n: Json): string {
  return `\n  ${green("✓")} Wrote ${n.path} (revision ${n.revision})\n`;
}

function renderNoteRemove(path: string): string {
  return `\n  ${green("✓")} Moved ${path} to the room's trash\n`;
}

function renderNoteRestore(note: Json): string {
  return `\n  ${green("✓")} Restored ${note.path}\n`;
}

const PAYERS: Record<string, string> = {
  own_key: "the owner's own API key",
  own_agent: "the owner's own agent",
  platform: "Delegate",
};

function renderSteward(s: Json): string {
  // Only people who may change the steward get its state.
  const state = String(s.state?.code ?? (s.settings?.enabled ? "on" : "off")).replaceAll("_", " ");
  const lines = ["", `  Steward: ${bold(state)}`];
  if (s.settings) {
    const duties = Object.entries<any>(s.settings).filter(([, value]) => value?.mode && value.mode !== "off");
    for (const [name, duty] of duties) lines.push(`    ${name.padEnd(14)}  ${duty.mode.padEnd(8)}  ${dim(duty.model)}`);
    lines.push(`  Costs up to ${usd(s.settings.max_cost_micros / 1e6)} an update and ${usd(s.settings.daily_cost_micros / 1e6)} a day`);
  }
  if (s.payer) lines.push(`  Paid by ${PAYERS[s.payer] ?? s.payer}`);
  else if (!s.delegate_offered) lines.push("  Nobody pays for it yet: choose who does in the room's Settings");
  if (s.run) lines.push(`  Last update: ${s.run.status.replaceAll("_", " ")}, ${new Date(s.run.created_at).toLocaleString()}`);
  return [...lines, ""].join("\n");
}

/** Money with two decimals, or up to four for sub-cent prices: $0.00, $0.30, $0.0594. */
function usd(amount: number): string {
  return `$${amount.toFixed(4).replace(/(\.\d\d\d??)0+$/, "$1")}`;
}

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function clip(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, width - 1)}…` : text;
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line && line.length + word.length + 1 > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  return line ? [...lines, line] : lines;
}

// ---- auth and config ----

function client(): Rooms {
  const config = readConfig();
  const apiKey = (process.env.DELEGATE_API_KEY || config.api_key)?.trim();
  if (!apiKey) {
    throw new RoomsError(
      `No API key: run dlgt-rooms login or set DELEGATE_API_KEY. Create a key at https://app.dlgt.io/keys${COMPANY_KEYS}`,
      0,
      "missing_api_key",
    );
  }
  const baseUrl = process.env.DELEGATE_API_BASE_URL || config.base_url || DEFAULT_BASE_URL;
  return new Rooms({ apiKey: checkKey(apiKey, where(baseUrl).site), baseUrl });
}

/** fetch quotes a key it can't send in its error, so a malformed one stops here. */
function checkKey(apiKey: string, site: string): string {
  if (/^dlg_[\x21-\x7e]+$/.test(apiKey)) return apiKey;
  throw new RoomsError(`That isn't a Delegate API key (they start with dlg_). Create one at ${site}/keys${COMPANY_KEYS}`, 0, "usage");
}

/** The app's address and a readable environment name for an API base URL. */
function where(baseUrl: string) {
  const site = baseUrl.replace(/\/api\/?$/, "");
  const host = new URL(site).host;
  return { site, host, env: host === "app.dlgt.io" ? "production" : host };
}

function readConfig(): { api_key?: string; base_url?: string } {
  try {
    return JSON.parse(readFileSync(CONFIG, "utf8"));
  } catch {
    return {};
  }
}

async function login(human: boolean): Promise<void> {
  const baseUrl = process.env.DELEGATE_API_BASE_URL || undefined;
  const { site, host, env } = where(baseUrl ?? DEFAULT_BASE_URL);
  const keysUrl = `${site}/keys`;
  const terminal = process.stdin.isTTY && process.stderr.isTTY;

  if (terminal) {
    process.stderr.write(
      `\n  Log in to Delegate (${env})\n\n` +
        `  1. Create an API key at ${keysUrl}\n` +
        `     (for a company's workspace: at /keys on the workspace's own address)\n` +
        `  2. Paste it below. Each character shows as •\n\n`,
    );
  }
  const entered = await readKey(`  API key (Enter opens ${host}/keys): `, () => {
    openBrowser(keysUrl);
    process.stderr.write(`\n  Opened ${keysUrl}. Paste the key here: `);
  });
  const apiKey = checkKey(entered.trim(), site);

  const rooms = new Rooms({ apiKey, baseUrl: baseUrl ?? DEFAULT_BASE_URL });
  try {
    await rooms.list({ limit: 1 }); // proves the key works before saving it
  } catch (error) {
    if (error instanceof RoomsError && error.status === 401) {
      throw new RoomsError(`${env} rejected that key. Create a new one at ${keysUrl}${COMPANY_KEYS}`, 401, "invalid_key");
    }
    throw error;
  }
  // dlgt reads this file too. A login without a base URL means production, so an old one goes.
  const config = { ...readConfig(), api_key: apiKey, base_url: baseUrl };
  mkdirSync(dirname(CONFIG), { recursive: true, mode: 0o700 });
  writeFileSync(CONFIG, JSON.stringify(config, null, 2) + "\n");
  chmodSync(CONFIG, 0o600);

  if (human) {
    console.log(`\n  ${green("✓")} Logged in to ${env}\n  ${green("✓")} Key saved to ${CONFIG.replace(homedir(), "~")}\n`);
  } else {
    console.log(JSON.stringify({ logged_in: env, saved: CONFIG }, null, 2));
  }
  if (terminal) {
    const name = await ask("  Name your tasks and notes appear under (Enter to skip): ");
    if (name) process.stderr.write(`${renderName(clean(await rooms.nameAgent(name)))}\n`);
  }
  if (human) console.log(`  ${dim("Next: dlgt-rooms list")}\n`);
}

/** One line typed at a terminal. Ctrl+C and Ctrl+D count as an empty one. */
function ask(question: string): Promise<string> {
  const lines = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    lines.on("close", () => resolve(""));
    lines.question(question, (answer) => {
      resolve(answer.trim());
      lines.close();
    });
  });
}

/**
 * Reads the key with a • per character, so a paste visibly lands. Enter on an
 * empty line calls onEmptyEnter (opens the keys page). Piped input
 * (echo "$KEY" | dlgt-rooms login) is read as-is.
 */
function readKey(prompt: string, onEmptyEnter: () => void): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return new Promise((resolve) => {
      let data = "";
      stdin.on("data", (chunk) => (data += chunk)).on("end", () => resolve(data));
    });
  }
  process.stderr.write(prompt);
  return new Promise((resolve) => {
    let key = "";
    const finish = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
    };
    const onData = (chunk: string) => {
      for (const ch of chunk.replace(/\u001b\[[\d;?]*[~A-Za-z]/g, "")) {
        if (ch === "\u0003" || ch === "\u0004") {
          finish();
          process.exit(130);
        } else if (ch === "\r" || ch === "\n") {
          if (key) {
            finish();
            return resolve(key);
          }
          onEmptyEnter();
        } else if (ch === "\u007f" || ch === "\b") {
          if (key) {
            key = key.slice(0, -1);
            process.stderr.write("\b \b");
          }
        } else if (ch >= " ") {
          key += ch;
          process.stderr.write("•");
        }
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    stdin.resume();
  });
}

function openBrowser(url: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  spawn(command, args as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

// ---- helpers ----

function utf8(bytes: Buffer, source: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); // ignoreBOM keeps the mark
  } catch {
    throw new RoomsError(`Notes are text, and ${source} isn't UTF-8 text`, 0, "usage");
  }
}

function jsonObject(value: string): Json {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    // refused below
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RoomsError(`--set needs a JSON object, such as '{"field": "value"}'`, 0, "usage");
  }
  return parsed;
}

function need(value: string | undefined, name: string): string {
  if (!value) throw new RoomsError(`Missing ${name}. Run dlgt-rooms --help`, 0, "usage");
  return value;
}

function number(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new RoomsError(`Not a number: ${value}`, 0, "usage");
  return parsed;
}

main().catch((error) => {
  const detail =
    error instanceof RoomsError
      ? { message: error.message, code: error.code, status: error.status || undefined }
      : { message: String(error?.message ?? error) };
  detail.message = detail.message.replace(/dlg_[\w-][^\s"]*/g, "dlg_…"); // a key typed as an argument
  // People get a sentence; agents and pipes get JSON.
  console.error(process.stderr.isTTY ? `\n  ✗ ${clean(detail.message)}\n` : JSON.stringify({ error: detail }, null, 2));
  process.exitCode = 1;
});
