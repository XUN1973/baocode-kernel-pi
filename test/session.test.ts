import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auxiliaryPrompt, checkHealth, forgetSession, getModels, getStatus, runAction } from "../plugin/src/status.ts";
import { sessionFiles } from "../plugin/src/launch.ts";
import { PiProcess } from "../plugin/src/rpc.ts";
import { fakeMcp, fakeModel, filesUnder, fill, KEY, sandbox, session, until } from "./harness.ts";

let model: ReturnType<typeof fakeModel>;
let mcp: ReturnType<typeof fakeMcp>;
let box: ReturnType<typeof sandbox>;
let open: ReturnType<typeof session>[] = [];

beforeAll(() => {
  model = fakeModel();
  mcp = fakeMcp();
});
afterAll(() => {
  model.stop();
  mcp.stop();
});
beforeEach(() => {
  box = sandbox();
  model.steps.length = 0;
  model.requests.length = 0;
  fill(box, { baseUrl: model.url });
});
afterEach(async () => {
  await Promise.all(open.map((s) => s.kernel.dispose?.()));
  open = [];
  box.remove();
});

function start(overrides: Parameters<typeof session>[1] = {}) {
  const s = session(box, { model: "org/m1", ...overrides });
  open.push(s);
  return s;
}
const system = () => JSON.stringify(model.requests.at(-1)!.body.messages.filter((m: any) => m.role === "system" || m.role === "developer"));
const toolNames = () => (model.requests.at(-1)!.body.tools ?? []).map((t: any) => t.function.name) as string[];
const sent = () => JSON.stringify(model.requests.at(-1)!.body.messages);

/** The command lines of every process whose command line has `mark`. */
function commandLines(mark: string): string {
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${mark}*' -and $_.Name -eq 'node.exe' -and $_.ProcessId -ne $PID } | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`;
  return Bun.spawnSync(["powershell", "-NoProfile", "-Command", script]).stdout.toString();
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("a turn", () => {
  test("streams thinking and text, with usage and context", async () => {
    const s = start();
    model.steps.push({ thinking: "hmm", text: "hello" });
    const turn = await s.send("hi");
    expect(turn.text).toBe("hello");
    expect(turn.items.find((i) => i.t === "thinking")?.text).toBe("hmm");
    expect(turn.events.filter((e) => e.type === "textDelta").map((e) => e.text).join("")).toBe("hmmhello");
    expect(turn.end.interrupted).toBe(false);
    expect(turn.end.usage).toMatchObject({ model: "org/m1", inputTokens: 50, outputTokens: 5 });
    expect(turn.events.find((e) => e.type === "usage").usage).toMatchObject({ window: 100_000 });
    expect(await s.kernel.contextUsage!()).toMatchObject({ maxTokens: 100_000, totalTokens: 55 });
    expect(model.requests[0]!.body.model).toBe("org/m1");
  });

  test("keeps the literal key off argv, files and pi's shell; no own AGENTS.md or skills", async () => {
    writeFileSync(join(box.cwd, "AGENTS.md"), "AGENTS-MARK");
    mkdirSync(join(box.cwd, ".agents", "skills", "x"), { recursive: true });
    writeFileSync(join(box.cwd, ".agents", "skills", "x", "SKILL.md"), "---\nname: x\ndescription: SKILL-MARK\n---\n");
    box.env.ANTHROPIC_API_KEY = "other-provider-secret";
    const s = start({ brief: { instructions: "BRIEF-MARK", files: [], skills: [] } });
    let lines = "";
    model.steps.push({ tool: "bash", args: { command: "env; echo END" } }, { text: "done" });
    const turn = await s.send("env");
    lines = commandLines("--mode rpc");
    const output = turn.tools[0].output as string;
    expect(turn.tools[0].status).toBe("succeeded");
    expect(output).toContain("END");
    expect(output).not.toContain("sek$$ret");
    expect(output).not.toContain("other-provider-secret");
    expect(lines).toContain("--mode rpc");
    expect(lines).not.toContain("sek$$ret");
    expect(model.requests.every((r) => r.auth === `Bearer ${KEY}`)).toBe(true);
    expect(filesUnder(box.data).filter((f) => f.text.includes("sek$$ret"))).toEqual([]);
    expect(system()).toContain("BRIEF-MARK");
    expect(sent()).not.toContain("AGENTS-MARK");
    expect(sent()).not.toContain("SKILL-MARK");
    await s.send("again");
    expect(system()).toContain("BRIEF-MARK");
  });

  test("awaits the edit hooks around write, edit and codemode's children", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const edits: string[] = [];
    const file = join(box.cwd, "a.txt");
    const s = start({
      beforeEdit: async (path) => {
        edits.push(`before ${path} ${existsSync(path)}`);
        await held;
      },
      afterEdit: async (path) => void edits.push(`after ${path} ${existsSync(path)}`),
    });
    model.steps.push(
      { tool: "write", args: { path: "a.txt", content: "one\n" } },
      { tool: "edit", args: { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] } },
      { tool: "codemode", args: { code: 'await tools.write({path:"b.txt",content:"cm"}); return 1' } },
      { text: "done" },
    );
    const running = s.send("write");
    await until(() => edits.length === 1);
    await Bun.sleep(300);
    expect(existsSync(file)).toBe(false);
    release();
    const turn = await running;
    const b = join(box.cwd, "b.txt");
    expect(edits).toEqual([
      `before ${file} false`, `after ${file} true`,
      `before ${file} true`, `after ${file} true`,
      `before ${b} false`, `after ${b} true`,
    ]);
    expect(turn.tools.map((t) => [t.tool, t.kind, t.status])).toEqual([
      ["codemode", "other", "succeeded"],
    ]);
    expect(turn.items.filter((i) => i.t === "diff").map((d) => [d.directory, d.fileName, d.added, d.removed])).toEqual([
      [box.cwd, "a.txt", 1, 0], [box.cwd, "a.txt", 1, 1], [box.cwd, "b.txt", 1, 0],
    ]);
  });

  test("an edit shows as running first where BaoCode takes its diff after that", async () => {
    box.env.BAOCODE_DIFF_ENDS_EDIT = "1";
    const s = start();
    model.steps.push({ tool: "write", args: { path: "a.txt", content: "one\n" } }, { text: "done" });
    const { events } = await s.send("write");
    const shown = events.filter((e) => e.type === "itemUpserted" && (e.item.t === "tool" || e.item.t === "diff"));
    expect(shown.map((e) => [e.item.t, e.item.status])).toEqual([["tool", "running"], ["diff", undefined]]);
    expect(new Set(shown.map((e) => e.id)).size).toBe(1);
  });

  test("a file written over shows what changed in it; an edit that failed is no diff", async () => {
    const s = start();
    writeFileSync(join(box.cwd, "a.txt"), "1\n2\n3\n4\n");
    model.steps.push(
      { tool: "write", args: { path: "a.txt", content: "1\ntwo\n3\n4\n5\n" } },
      { tool: "edit", args: { path: "a.txt", edits: [{ oldText: "MISSING", newText: "x" }] } },
      { text: "done" },
    );
    const turn = await s.send("write");
    const diffs = turn.items.filter((i) => i.t === "diff");
    expect(diffs.map((d) => [d.added, d.removed])).toEqual([[2, 1]]);
    expect(diffs[0].lines).toContainEqual({ type: "added", lineNumber: 5, text: "5" });
    expect(turn.tools.map((t) => [t.tool, t.status])).toEqual([["edit", "failed"]]);
  });

  test("a refused edit does not happen", async () => {
    const s = start({ beforeEdit: async () => Promise.reject(new Error("no")) });
    model.steps.push({ tool: "write", args: { path: "a.txt", content: "x" } });
    const turn = await s.send("write");
    expect(existsSync(join(box.cwd, "a.txt"))).toBe(false);
    expect(turn.tools[0].status).toBe("failed");
  });

  test("offers MCP tools directly and limits pi's own tools to the workspace's", async () => {
    const s = start({ mcpServers: [mcp.config], workspace: { folders: [box.cwd], tools: ["Read", "Grep"] } });
    model.steps.push({ tool: "mcp__baocode__echo", args: { t: "42" } }, { tool: "bash", args: { command: "echo hi" } }, { text: "done" });
    const turn = await s.send("mcp");
    expect(toolNames().sort()).toEqual(["grep", "mcp__baocode__echo", "read"]);
    expect(mcp.calls).toEqual(["42"]);
    expect(turn.tools[0]).toMatchObject({ kind: "mcp", status: "succeeded", output: "ECHO-42" });
    expect(turn.tools[1].status).toBe("failed");
  });

  test("sends images, and shows the ones tools return", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGP4z8DwnwGM/zMwAAAf7gP9NRsAMwAAAABJRU5ErkJggg==";
    writeFileSync(join(box.cwd, "p.png"), Buffer.from(png, "base64"));
    const s = start();
    model.steps.push({ tool: "read", args: { path: "p.png" } });
    const turn = await s.send("look", { images: [{ data: png, mediaType: "image/png" }] });
    expect(JSON.stringify(model.requests[0]!.body.messages)).toContain("data:image/png;base64,");
    expect(turn.tools[0].images?.[0]?.mediaType).toBe("image/png");
    fill(box, { baseUrl: model.url, images: false });
    const dropped = start({ model: "m2" });
    const second = await dropped.send("look", { images: [{ data: png, mediaType: "image/png" }] });
    expect(second.notices[0]).toMatchObject({ kind: "warning" });
  });

  test("takes new settings and model from the next turn, and falls back to the highest effort", async () => {
    const other = fakeModel();
    const s = start({ effort: "max" });
    const first = await s.send("one");
    expect(first.notices[0]).toMatchObject({ kind: "warning", text: expect.stringContaining('"high"') });
    expect(model.requests[0]!.body.reasoning_effort).toBe("high");
    fill(box, { baseUrl: other.url, models: "a/b" }, "k2");
    await s.kernel.select!("model", "a/b");
    await s.kernel.select!("effort", "low");
    await s.send("two");
    expect(other.requests[0]).toMatchObject({ auth: "Bearer k2", body: { model: "a/b", reasoning_effort: "low" } });
    other.stop();
  });

  test("fails, unanswered, on a model the provider does not have", async () => {
    const s = start();
    await s.send("one");
    await s.kernel.select!("model", "nope");
    const turn = await s.send("two");
    expect(model.requests.length).toBe(1);
    expect(turn.end.interrupted).toBe(true);
    expect(turn.notices[0]).toMatchObject({ kind: "error", text: expect.stringContaining("nope") });
  });

  test("says what is missing in the settings, and goes on once it is filled in", async () => {
    box.host.secrets = {};
    const s = start();
    const turn = await s.send("one");
    expect(turn.notices[0]).toMatchObject({ kind: "error", text: expect.stringContaining("API key") });
    fill(box, { baseUrl: model.url });
    expect((await s.send("two")).text).toBe("ok");
  });

  test("lists the models of the settings with the efforts pi has for them", async () => {
    fill(box, { baseUrl: model.url, models: "org/m1, claude-opus-5-5, gpt-5.6-sol" });
    const { models, effortsByModel } = await getModels(box.host);
    expect(models.map((m) => m.id)).toEqual(["org/m1", "claude-opus-5-5", "gpt-5.6-sol"]);
    expect(effortsByModel!["org/m1"]!.map((e) => e.id)).toContain("high");
    expect(effortsByModel!["claude-opus-5-5"]!.map((e) => e.id)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    fill(box, { baseUrl: model.url, models: "org/m1", thinking: false });
    expect((await getModels(box.host)).effortsByModel!["org/m1"]!.map((e) => e.id)).toEqual(["off"]);
    box.host.secrets = {};
    expect(await getModels(box.host)).toEqual({ models: [] });
  });

  test("lists the models also when pi does not start, and asks it only for what is not known", async () => {
    fill(box, { baseUrl: model.url, models: "org/m1" });
    const known = await getModels(box.host);
    // Bun has no "rpc" mode: it ends at once.
    box.host.config.binaryPath = process.execPath;
    const logged: string[] = [];
    box.host.log = (_: string, text: string) => void logged.push(text);
    expect(await getModels(box.host, false)).toEqual(known);
    expect(logged).toEqual([]);
    box.host.config.models = "org/m1, org/m2";
    const { models, effortsByModel } = await getModels(box.host, false);
    expect(models.map((m) => m.id)).toEqual(["org/m1", "org/m2"]);
    expect(Object.keys(effortsByModel!)).toEqual(["org/m1"]);
    expect(logged).toHaveLength(1);
  });

  test("tests the connection", async () => {
    const run = () => runAction(box.host, "test", new AbortController().signal);
    expect(await run()).toMatchObject({ ok: true });
    model.steps.push({ status: 401 });
    expect(await run()).toMatchObject({ ok: false, message: expect.stringContaining("fake 401") });
  });

  test("shows retries and model errors", async () => {
    const s = start();
    model.steps.push({ status: 400 });
    const bad = await s.send("one");
    expect(bad.notices.at(-1)).toMatchObject({ kind: "error", text: expect.stringContaining("fake 400") });
    expect(bad.end.interrupted).toBe(true);
    model.steps.push({ status: 503 }, { text: "back" });
    const retried = await s.send("two");
    expect(retried.notices.some((n) => n.kind === "retry")).toBe(true);
    expect(retried.text).toBe("back");
    expect(retried.end.interrupted).toBe(false);
  });

  test("compacts on /compact", async () => {
    const s = start();
    model.steps.push({ text: "long ".repeat(8000) }, { text: "long ".repeat(8000) }, { text: "long ".repeat(8000) });
    await s.send("one ".repeat(8000));
    await s.send("two");
    await s.send("three");
    model.steps.push({ text: "SUMMARY" }, { text: "SUMMARY" });
    const turn = await s.send("/compact keep the facts");
    expect(turn.notices).toMatchObject([{ kind: "compaction", compaction: { auto: false } }]);
    expect(turn.events.some((e) => e.type === "compactionRecorded")).toBe(true);
    expect(turn.events.filter((e) => e.type === "activity")[0].kind).toBe("compacting");
    expect(turn.end.interrupted).toBe(false);
  });

  test("lists slash commands, the host's among them, and never runs its own from a prompt", async () => {
    const command = join(box.root, "greet.md");
    writeFileSync(command, "---\ndescription: Greets\n---\nGREETING $ARGUMENTS");
    const s = start({ brief: { files: [], skills: [], commands: [{ name: "greet", path: command }] } });
    await s.kernel.prepare!(undefined as any);
    expect(s.states.at(-1).commands.map((c: any) => c.name)).toEqual(expect.arrayContaining(["compact", "greet"]));
    expect(s.states.at(-1).commands.some((c: any) => c.name.startsWith("baocode"))).toBe(false);
    await s.send("/greet bob");
    expect(sent()).toContain("GREETING bob");
    await s.send('/baocode-setup {"prompt":"x","tools":null,"mcp":[]}');
    expect(model.requests.length).toBe(2);
  });
});

describe("the process", () => {
  test("cancel stops the turn and the next one runs", async () => {
    const s = start();
    model.steps.push({ slow: true });
    const running = s.send("slow");
    await until(() => s.events.some((e) => e.type === "textDelta"));
    await s.kernel.cancel!();
    const turn = await running;
    expect(turn.end.interrupted).toBe(true);
    expect(turn.notices).toEqual([]);
    expect((await s.send("again")).text).toBe("ok");
  });

  test("a silent turn is aborted", async () => {
    box.env.BAOCODE_PI_STALL_MS = "1500";
    const s = start();
    model.steps.push({ hang: true });
    const turn = await s.send("hang");
    expect(turn.notices.at(-1)).toMatchObject({ kind: "error", text: expect.stringContaining("stopped responding") });
    expect(turn.end.interrupted).toBe(true);
  });

  test("an exit fails the turn; the next one starts pi again with the history", async () => {
    const s = start();
    await s.send("REMEMBER-ME");
    model.steps.push({ slow: true });
    const running = s.send("slow");
    await until(() => model.requests.length === 2);
    const pid = Number(commandLines(s.sessionId()).split(" ")[0]);
    expect(pid).toBeGreaterThan(0);
    process.kill(pid);
    const turn = await running;
    expect(turn.notices.at(-1)).toMatchObject({ kind: "error", text: expect.stringContaining("pi exited") });
    await s.send("after");
    expect(sent()).toContain("REMEMBER-ME");
  });

  test("release during a tool stops the turn and leaves no process", async () => {
    const s = start();
    model.steps.push({ tool: "bash", args: { command: 'node -e "setTimeout(()=>{}, 60000)" tool-mark' } });
    const running = s.send("sleep");
    await until(() => s.events.some((e) => e.item?.t === "terminal"));
    await Bun.sleep(500);
    const pid = Number(commandLines("tool-mark").split(" ")[0]);
    expect(pid).toBeGreaterThan(0);
    await s.kernel.release!();
    const turn = await running;
    expect(turn.end.interrupted).toBe(true);
    expect(turn.notices).toEqual([]);
    await until(() => !alive(pid), 5000);
  }, 40_000);

  test("a pi that does not leave on stdin EOF has its process tree killed", async () => {
    const stuck = join(box.root, "stuck.js");
    writeFileSync(stuck, `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"]);
console.log(JSON.stringify({ type: "child", pid: c.pid }));
setInterval(() => {}, 1000);`);
    const pi = new PiProcess(Bun.which("node")!, [stuck], box.cwd, box.env as Record<string, string>);
    let child = 0;
    pi.onRecord = (record) => void (child = record.pid);
    await until(() => child > 0);
    await pi.close(300);
    expect(pi.alive).toBe(false);
    await until(() => !alive(child), 5000);
  });

  test("a cancel while the host holds an edit leaves the file alone", async () => {
    let release!: () => void;
    let asked = false;
    const s = start({
      beforeEdit: () => new Promise<void>((resolve) => ((asked = true), (release = resolve))),
    });
    model.steps.push({ tool: "write", args: { path: "a.txt", content: "x" } });
    const running = s.send("write");
    await until(() => asked);
    const cancelled = s.kernel.cancel!();
    release();
    await cancelled;
    expect((await running).end.interrupted).toBe(true);
    expect(existsSync(join(box.cwd, "a.txt"))).toBe(false);
  });

  test("an MCP server that cannot be reached is told", async () => {
    const s = start({ mcpServers: [{ name: "gone", type: "http", url: "http://127.0.0.1:1/mcp" }] });
    const turn = await s.send("hi");
    expect(turn.text).toBe("ok");
    expect(turn.notices).toMatchObject([{ kind: "warning", text: expect.stringContaining("gone") }]);
  });

  test("resumes by id, renames, and forgets the session file", async () => {
    const first = start();
    await first.send("REMEMBER-ME");
    await first.kernel.rename!("My title");
    const id = first.sessionId();
    await first.kernel.dispose!();
    const [file] = sessionFiles(box.data, id);
    expect(filesUnder(box.data).find((f) => f.path === file)!.text).toContain("My title");
    const second = start({ resume: { id, title: "", updatedAt: 0, cwd: box.cwd } });
    await second.send("next");
    expect(sent()).toContain("REMEMBER-ME");
    await second.kernel.dispose!();
    await forgetSession(box.host, { sessionId: id });
    expect(sessionFiles(box.data, id)).toEqual([]);
  });

  test("an auxiliary prompt has no tools and saves nothing", async () => {
    model.steps.push({ text: "a title" });
    const params = { prompt: "name it", systemPrompt: "ONLY-THIS", model: "org/m1" };
    const result = await auxiliaryPrompt(box.host, params, new AbortController().signal);
    expect(result.text).toBe("a title");
    expect(toolNames()).toEqual([]);
    expect(model.requests[0]!.body.messages[0].content).toBe("ONLY-THIS");
    expect(filesUnder(box.data).filter((f) => f.path.endsWith(".jsonl"))).toEqual([]);
    model.steps.push({ hang: true });
    const stop = new AbortController();
    const pending = auxiliaryPrompt(box.host, params, stop.signal);
    pending.catch(() => {});
    await until(() => model.requests.length === 2);
    stop.abort(new Error("cancelled by host"));
    await expect(pending).rejects.toThrow("cancelled by host");
  });

  test("reports health and status, and installs through npm", async () => {
    expect(await checkHealth(box.host)).toMatchObject({ status: "ready", version: expect.stringMatching(/^1\./) });
    expect((await getStatus(box.host)).cards.map((c) => c.actions?.[0]?.id)).toEqual(["install", "test"]);
    // A stand-in npm: nothing is installed.
    const bin = join(box.root, "bin");
    mkdirSync(bin);
    const script = join(bin, "npm-cli.js");
    writeFileSync(script, `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(require("node:path").join(__dirname, "..", "npm.log"), process.argv.slice(2).join(" "));`, { mode: 0o755 });
    if (process.platform === "win32") writeFileSync(join(bin, "npm.cmd"), `@ECHO off\r\nnode "%~dp0\\npm-cli.js" %*\r\n`);
    else symlinkSync(script, join(bin, "npm"));
    const env = Object.fromEntries(Object.entries(box.env).filter(([name]) => name.toUpperCase() !== "PATH"));
    const host = { ...box.host, env: { ...env, PATH: [bin, process.env.PATH].join(process.platform === "win32" ? ";" : ":") } };
    expect(await runAction(host, "install", new AbortController().signal)).toMatchObject({ ok: true });
    expect(filesUnder(box.root).find((f) => f.path.endsWith("npm.log"))!.text).toContain("@earendil-works/pi-coding-agent");
    const missing = { ...box.host, config: { binaryPath: join(box.root, "none", "pi") } };
    expect(await checkHealth(missing)).toMatchObject({ status: "failed" });
  });
});
