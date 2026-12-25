import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginStatusPanel } from "@baocode/kernel-sdk";
import pkg from "../plugin/package.json";
import { findModel, readEntries } from "../plugin/src/providers.ts";
import { getModels, getStatus, runAction } from "../plugin/src/status.ts";
import type { ModelRow } from "../plugin/src/window.ts";
import { fetchModels, guessProtocol, proxyFor } from "../plugin/src/upstream.ts";
import { readConnection } from "../plugin/src/settings.ts";
import { fakeModel, sandbox, session } from "./harness.ts";

let model: ReturnType<typeof fakeModel>;
let gateway: ReturnType<typeof Bun.serve>;
let asked: { path: string; headers: Headers }[];
let list: unknown;
let box: ReturnType<typeof sandbox>;
let answers: (string | null)[];
let secrets: Map<string, string>;
let panel: PluginStatusPanel;

beforeEach(() => {
  model = fakeModel();
  asked = [];
  list = { data: [{ id: "vendor/x:free", context_length: 1_000_000 }, { id: "b" }, ...Array.from({ length: 10 }, (_, i) => ({ id: `m${i}` }))] };
  // Lists its models, and hands the rest to the fake model.
  gateway = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method === "GET") {
        asked.push({ path: pathname, headers: request.headers });
        return list ? Response.json(list) : new Response(`bad key ${request.headers.get("authorization")}`, { status: 401 });
      }
      return fetch(model.url + pathname.replace(/^\/v1/, ""), { method: "POST", headers: request.headers, body: await request.text() });
    },
  });
  box = sandbox();
  answers = [];
  secrets = new Map();
  Object.assign(box.host, {
    promptInput: async () => answers.shift() ?? null,
    getSecret: async (key: string) => secrets.get(key) ?? null,
    setSecret: async (key: string, value: string) => void secrets.set(key, value),
    deleteSecret: async (key: string) => void secrets.delete(key),
    reportStatusUpdated: (next: PluginStatusPanel) => (panel = next),
    reportModelsUpdated: () => {},
  });
});
afterEach(() => {
  gateway.stop(true);
  model.stop();
  box.remove();
});

const base = () => `http://127.0.0.1:${gateway.port}`;
const run = (id: string) => runAction(box.host, id, new AbortController().signal);
const card = () => panel.cards.findLast((c) => c.id.startsWith("provider-"))!;
const zh = (text: any) => (typeof text === "string" ? text : text.zh);
const rows = () => card().rows!.map((r) => [zh(r.label), zh(r.value), r.action?.id.split(":")[0]]);
const buttons = () => card().actions!.map((a) => a.id.split(":")[0]);

/** Plays the browser: without Edge or Chrome in its environment the plugin asks BaoCode to open the page. */
async function openWindow(id: string) {
  const opened = Promise.withResolvers<string>();
  for (const name of ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"]) delete box.host.env[name];
  box.host.openUrl = async (url: string) => (opened.resolve(url), true);
  const abort = new AbortController();
  const action = runAction(box.host, `models:${id}`, abort.signal);
  const url = await opened.promise;
  const page = new AbortController();
  const events = await fetch(`${url}/events`, { signal: page.signal });
  const reader = events.body!.getReader();
  const read = async () => new TextDecoder().decode((await reader.read()).value);
  const rows = JSON.parse((await read()).slice("data: ".length)) as ModelRow[];
  return {
    url, rows, abort, action, read,
    toggle: async (model: string, enabled: boolean): Promise<ModelRow[]> =>
      (await fetch(`${url}/toggle`, { method: "POST", headers: { origin: new URL(url).origin }, body: JSON.stringify({ id: model, enabled }) })).json() as any,
    levels: async (model: string, levels: string[] | null): Promise<ModelRow[]> =>
      (await fetch(`${url}/levels`, { method: "POST", headers: { origin: new URL(url).origin }, body: JSON.stringify({ id: model, levels }) })).json() as any,
    close: () => (page.abort(), action),
  };
}

async function add(key = "k-added") {
  answers = [base(), key];
  const result = await run("add");
  return { result, id: (await readEntries(box.host)).at(-1)!.id };
}

test("a provider added on the page: fetched, enabled, used, taken away", async () => {
  const { result, id } = await add();
  expect(result).toMatchObject({ ok: true, message: expect.stringContaining("12 models") });
  expect(asked[0]).toMatchObject({ path: "/v1/models" });
  expect(asked[0]!.headers.get("authorization")).toBe("Bearer k-added");
  expect(card().badge?.tone).toBe("warning");
  expect(rows()[4]).toEqual(["模型列表", "已启用 0 个，共 12 个", "models"]);

  const w = await openWindow(id);
  expect(w.rows.map((r) => r.id)).toEqual(["vendor/x:free", "b", ...Array.from({ length: 10 }, (_, i) => `m${i}`)]);
  expect(w.rows[0]).toEqual({ id: "vendor/x:free", enabled: false, detail: "1M" });
  await w.toggle("b", true);
  await w.toggle("m9", true);
  expect((await w.toggle("vendor/x:free", true)).filter((r) => r.enabled).map((r) => r.id)).toEqual(["vendor/x:free", "b", "m9"]);
  // The card follows while the window is open.
  expect(rows()[4]![1]).toBe("已启用 3 个，共 12 个");
  await w.toggle("m9", false);
  expect(await w.close()).toMatchObject({ ok: true });
  expect(rows().length).toBe(5);
  expect(card().badge?.tone).toBe("success");
  expect(buttons()).toEqual(["test", "testall", "manual", "fetch", "delete"]);
  expect((await getModels(box.host)).models.map((m) => [m.id, m.label])).toEqual([[`${id}:vendor/x:free`, "vendor/x:free"], [`${id}:b`, "b"]]);

  const s = session(box, { model: `${id}:vendor/x:free` });
  expect((await s.send("hi")).text).toBe("ok");
  await s.kernel.dispose!();
  expect(model.requests[0]).toMatchObject({ auth: "Bearer k-added", body: { model: "vendor/x:free" } });

  // Where the key is not.
  expect(readFileSync(join(box.data, "providers.json"), "utf8")).not.toContain("k-added");
  expect(JSON.stringify(await getStatus(box.host))).not.toContain("k-added");

  await run(`delete:${id}`);
  expect(secrets.size).toBe(0);
  await expect(findModel(box.host, `${id}:b`)).rejects.toThrow();
});

test("models by hand, tested, and kept when fetched again", async () => {
  const { id } = await add();
  answers = ["mine=200000, b"];
  await run(`manual:${id}`);
  await run(`fetch:${id}`);
  expect((await readEntries(box.host)).at(-1)!.provider!.models).toEqual([{ id: "b" }, { id: "mine", contextWindow: 200_000 }]);

  expect(await run(`testall:${id}`)).toMatchObject({ ok: true });
  expect(model.requests.map((r) => r.body.model).sort()).toEqual(["b", "mine"]);
  model.steps.push({ status: 400 });
  expect(await run(`test:${id}`)).toMatchObject({ ok: false, message: expect.stringContaining("b: ") });
  const w = await openWindow(id);
  expect(w.rows.find((r) => r.id === "b")).toMatchObject({ detail: "test failed", failed: true });
  expect(w.rows.find((r) => r.id === "mine")!.detail).toMatch(/^\d+\.\d s · 200K$/);
  await w.close();
});

test("its name, address, protocol and key are changed one by one; a cancelled dialog changes nothing", async () => {
  const { id } = await add();
  answers = ["Mine"];
  await run(`name:${id}`);
  expect(card().title).toBe("Mine");
  await run(`protocol:${id}`);
  await run(`protocol:${id}`);
  expect((await readEntries(box.host)).at(-1)).toMatchObject({ protocol: "anthropic", baseUrl: base() });
  answers = ["k-other"];
  await run(`key:${id}`);
  await run(`fetch:${id}`);
  expect(asked.at(-1)!.headers.get("x-api-key")).toBe("k-other");
  answers = ["not a url"];
  expect(await run(`url:${id}`)).toMatchObject({ ok: false });
  const before = await readEntries(box.host);
  for (const what of ["name", "url", "key", "manual"]) await run(`${what}:${id}`);
  expect(await readEntries(box.host)).toEqual(before);
  answers = [null];
  await run("add");
  answers = [base(), null];
  await run("add");
  expect((await readEntries(box.host)).length).toBe(1);
});

test("a refused key is told without showing it, and the provider stays to be put right", async () => {
  list = null;
  const { result } = await add("k-secret");
  expect(result).toMatchObject({ ok: false, message: expect.stringContaining("HTTP 401") });
  expect(JSON.stringify(result)).not.toContain("k-secret");
  expect((await readEntries(box.host)).length).toBe(1);
});

test("the settings form's provider takes its models from upstream too", async () => {
  const schema = pkg.baocode.configSchema as Record<string, unknown>;
  expect(Object.keys(schema).filter((k) => /\d$/.test(k))).toEqual([]);
  box.host.config = { baseUrl: base(), name: "Main", models: "named" };
  box.host.secrets = { apiKey: "k-main" };
  expect(await run("fetch:main")).toMatchObject({ ok: true });
  const w = await openWindow("main");
  await w.toggle("b", true);
  // In the form is where a model named there is taken out.
  expect(w.rows[0]).toEqual({ id: "named", enabled: true, detail: "named in Configuration", fixed: true });
  await w.close();
  expect(buttons()).not.toContain("delete");
  const { id } = await add();
  const w2 = await openWindow(id);
  await w2.toggle("b", true);
  await w2.close();
  expect((await getModels(box.host)).models.map((m) => [m.id, m.group?.label])).toEqual([["named", "Main"], ["b", "Main"], [`${id}:b`, `127.0.0.1:${gateway.port}`]]);
  expect((await findModel(box.host, "b")).provider.key).toBe("k-main");
  expect((await findModel(box.host, `${id}:b`)).provider.key).toBe("k-added");
});

test("each protocol's list of models", async () => {
  const ask = (protocol: string) => fetchModels(readConnection({ protocol, baseUrl: base(), key: "k" }, "en"), {}, new AbortController().signal);
  list = { data: [{ id: "claude", max_input_tokens: 5 }] };
  expect(await ask("anthropic")).toEqual([{ id: "claude", contextWindow: 5 }]);
  expect(asked.at(-1)!.path).toBe("/v1/models");
  list = { models: [{ name: "models/g", inputTokenLimit: 9, supportedGenerationMethods: ["generateContent"] }, { name: "models/e", supportedGenerationMethods: ["embedContent"] }] };
  expect(await ask("gemini")).toEqual([{ id: "g", contextWindow: 9 }]);
  expect(asked.at(-1)!.path).toBe("/v1beta/models");
  expect(["https://api.anthropic.com", "https://generativelanguage.googleapis.com", "https://x.example/v1"].map(guessProtocol)).toEqual(["anthropic", "gemini", "openaiChat"]);
  const env = { HTTPS_PROXY: "http://p:1", HTTP_PROXY: "http://p:2", NO_PROXY: ".corp.example" };
  expect(["https://a.example", "http://127.0.0.1:8798", "https://x.corp.example"].map((url) => proxyFor(new URL(url), env))).toEqual(["http://p:1", undefined, undefined]);
  expect(existsSync(join(box.data, "providers.json"))).toBe(false);
});

test("the window is this machine's own, and closes when the action is cancelled", async () => {
  const { id } = await add();
  const w = await openWindow(id);
  const { origin, port, pathname } = new URL(w.url);
  const html = await (await fetch(w.url)).text();
  expect(html).not.toContain("k-added");
  const status = async (path: string, init?: RequestInit) => (await fetch(origin + path, init)).status;
  const body = JSON.stringify({ id: "b", enabled: true });
  expect(await status("/")).toBe(404);
  expect(await status(`/wrong/events`)).toBe(404);
  expect(await status(pathname, { headers: { host: `evil.example:${port}` } })).toBe(404);
  expect(await status(`${pathname}/toggle`, { method: "POST", body, headers: { origin: "https://evil.example" } })).toBe(404);
  expect((await readEntries(box.host)).at(-1)!.provider).toBeUndefined();
  w.abort.abort();
  expect(await w.read()).toContain("event: close");
  await w.action.catch(() => {});
  await expect(fetch(w.url)).rejects.toThrow();
});

test("the enabled models are listed below the buttons of their provider", async () => {
  const { id } = await add();
  const listed = () => panel.cards.find((c) => c.id === `enabled-${id}`)?.rows!.map((r) => [r.label, r.value, r.badge?.tone, r.action?.id]);
  expect(listed()).toBeUndefined();
  const w = await openWindow(id);
  await w.toggle("b", true);
  await w.toggle("vendor/x:free", true);
  await w.close();
  expect(panel.cards.map((c) => c.id).slice(-2)).toEqual([`provider-${id}`, `enabled-${id}`]);
  // As upstream has them.
  expect(listed()).toEqual([["vendor/x:free", "1M", undefined, `off:${id}:vendor/x:free`], ["b", "", undefined, `off:${id}:b`]]);
  model.steps.push({ status: 400 });
  await run(`test:${id}`);
  panel = await getStatus(box.host);
  expect(listed()![0]!.slice(1, 3)).toEqual(["1M", "error"]);
  await run(`off:${id}:vendor/x:free`);
  expect(listed()!.map((r) => r[0])).toEqual(["b"]);
  await run(`off:${id}:b`);
  expect(listed()).toBeUndefined();
});

test("the effort levels of a model are chosen in the window, and reach BaoCode and the provider", async () => {
  const { id } = await add();
  const reports: any[] = [];
  box.host.reportModelsUpdated = (result: any) => void reports.push(result);
  const w = await openWindow(id);
  const ref = `${id}:vendor/x:free`;
  // At once, before pi was asked; then with what pi says, shown in the window as well.
  await w.toggle("vendor/x:free", true);
  expect(reports[0]).toMatchObject({ models: [{ id: ref }], effortsByModel: {} });
  expect(await w.read()).toContain('"levels":["off","minimal","low","medium","high","xhigh"],"custom":false');
  expect(reports.at(-1).effortsByModel[ref].map((e: any) => e.id)).toEqual(["off", "minimal", "low", "medium", "high", "xhigh"]);

  const chosen = await w.levels("vendor/x:free", ["max", "low", "nonsense"]);
  expect(chosen[0]).toMatchObject({ levels: ["low", "max"], custom: true });
  expect(reports.at(-1).effortsByModel[ref].map((e: any) => e.id)).toEqual(["low", "max"]);
  await w.close();
  expect((await getModels(box.host)).effortsByModel![ref]!.map((e) => e.id)).toEqual(["low", "max"]);
  const s = session(box, { model: ref, effort: "max" });
  await s.send("hi");
  await s.kernel.select!("effort", "low");
  await s.send("again");
  await s.kernel.dispose!();
  expect(model.requests.map((r) => r.body.reasoning_effort)).toEqual(["max", "low"]);

  const again = await openWindow(id);
  expect((await again.levels("vendor/x:free", null))[0]).toMatchObject({ levels: ["off", "minimal", "low", "medium", "high", "xhigh"], custom: false });
  await again.close();
}, 30_000);

test("the window shows what upstream lists by now, and keeps what is there", async () => {
  const { id } = await add();
  answers = ["mine"];
  await run(`manual:${id}`);
  const ids = async () => (await readEntries(box.host)).at(-1)!.catalogue.map((m) => m.id);
  const before = await ids();
  list = { data: [{ id: "brand-new" }, { id: "b" }] };
  const w = await openWindow(id);
  const shown = w.rows.some((r) => r.id === "brand-new") ? JSON.stringify(w.rows) : await w.read();
  expect(shown).toContain('"brand-new"');
  expect(await ids()).toEqual([...before, "brand-new"]);
  await w.close();
  expect((await getModels(box.host)).models.map((m) => m.label)).toEqual(["mine"]);
  // Upstream refuses: the window opens all the same.
  list = null;
  const again = await openWindow(id);
  expect(again.rows).toHaveLength(before.length + 1);
  await again.close();
});

test("a click is not kept waiting for pi or npm", async () => {
  const { id } = await add();
  await getStatus(box.host);
  const w = await openWindow(id);
  await w.toggle("b", true);
  await w.close();
  await getModels(box.host);
  // Both would fail now.
  box.host.env.PATH = box.host.env.Path = "";
  let listed = 0;
  box.host.reportModelsUpdated = () => void (listed = performance.now());
  const started = performance.now();
  await run(`off:${id}:b`);
  expect(listed - started).toBeLessThan(200);
  expect(performance.now() - started).toBeLessThan(200);
  expect(panel.version).toMatch(/^\d/);
});

test("a gateway's name for a model is known by the model's own", async () => {
  box.host.config = { baseUrl: base(), models: "deepseek-v4.1-flash, global:deepseek-v4.1-flash, vendor/deepseek-v4.1-flash:free, global:deepseek-v4.1-flash-sg" };
  box.host.secrets = { apiKey: "k" };
  const { effortsByModel } = await getModels(box.host);
  for (const levels of Object.values(effortsByModel!)) expect(levels.map((l) => l.id)).toEqual(["off", "low", "high", "xhigh", "max"]);
});

test("xhigh is there for every model without being set, and reaches the provider", async () => {
  box.host.config = { baseUrl: base(), models: "org/m1, deepseek-v4.1-flash" };
  box.host.secrets = { apiKey: "k" };
  const s = session(box, { model: "org/m1", effort: "xhigh" });
  expect((await s.send("one")).notices).toEqual([]);
  await s.kernel.select!("effort", "high");
  await s.send("two");
  await s.kernel.select!("model", "deepseek-v4.1-flash");
  await s.kernel.select!("effort", "xhigh");
  await s.send("three");
  await s.kernel.dispose!();
  expect(model.requests.map((r) => [r.body.model, r.body.reasoning_effort])).toEqual([["org/m1", "xhigh"], ["org/m1", "high"], ["deepseek-v4.1-flash", "xhigh"]]);
}, 30_000);
