import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginStatusPanel } from "@baocode/kernel-sdk";
import pkg from "../plugin/package.json";
import { findModel, readEntries } from "../plugin/src/providers.ts";
import { getModels, getStatus, runAction } from "../plugin/src/status.ts";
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
const card = () => panel.cards.at(-1)!;
const zh = (text: any) => (typeof text === "string" ? text : text.zh);
const rows = () => card().rows!.map((r) => [zh(r.label), zh(r.value), r.action?.id.split(":")[0]]);
const buttons = () => card().actions!.map((a) => a.id.split(":")[0]);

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
  // Folded: the first few, below the count and the search.
  expect(rows().slice(4)).toEqual([
    ["模型列表", "已启用 0 个，共 12 个", "all"], ["搜索", "按模型 ID 查找", "search"],
    ["vendor/x:free", "1M", "on"], ["b", "", "on"], ["m0", "", "on"], ["m1", "", "on"], ["m2", "", "on"],
  ]);

  await run(`on:${id}:vendor/x:free`);
  await run(`on:${id}:b`);
  expect(card().badge?.tone).toBe("success");
  await run(`on:${id}:m9`);
  // Enabled ones come first while folded; unfolded, each stays in its place.
  expect(rows().slice(6).map((r) => r[0])).toEqual(["vendor/x:free", "b", "m9", "m0", "m1"]);
  await run(`all:${id}`);
  expect(rows().slice(6, -1).map((r) => r[0])).toEqual(["vendor/x:free", "b", ...Array.from({ length: 10 }, (_, i) => `m${i}`)]);
  expect([rows()[4]![2], rows().at(-1)![2]]).toEqual(["all", "all"]);
  await run(`all:${id}`);
  expect(rows().length).toBe(11);
  await run(`off:${id}:m9`);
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

test("models by hand, searched, tested, and kept when fetched again", async () => {
  const { id } = await add();
  answers = ["mine=200000, b"];
  await run(`manual:${id}`);
  answers = ["MIN"];
  await run(`search:${id}`);
  expect(rows().slice(4)).toEqual([["模型列表", "已启用 2 个，共 13 个", "all"], ["搜索", "“MIN”：找到 1 个", "search"], ["mine", "200K", "off"]]);
  await run(`search:${id}`);
  await run(`fetch:${id}`);
  expect((await readEntries(box.host)).at(-1)!.provider!.models).toEqual([{ id: "mine", contextWindow: 200_000 }, { id: "b" }]);

  expect(await run(`testall:${id}`)).toMatchObject({ ok: true });
  expect(model.requests.map((r) => r.body.model).sort()).toEqual(["b", "mine"]);
  model.steps.push({ status: 400 });
  expect(await run(`test:${id}`)).toMatchObject({ ok: false, message: expect.stringContaining("mine: ") });
  const tones = (await getStatus(box.host)).cards.at(-1)!.rows!.filter((r) => ["b", "mine"].includes(String(r.label))).map((r) => [r.label, r.badge?.tone, /^\d+\.\d s/.test(String(r.value))]);
  expect(tones).toEqual([["mine", "error", false], ["b", "success", true]]);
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
  await run("on:main:b");
  // In the form is where a model named there is taken out.
  expect(rows().slice(5, 7)).toEqual([["named", "", undefined], ["b", "", "off"]]);
  expect(buttons()).not.toContain("delete");
  const { id } = await add();
  await run(`on:${id}:b`);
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
