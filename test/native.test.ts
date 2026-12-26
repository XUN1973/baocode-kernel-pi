import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { conversationFiles, sessionFiles } from "../plugin/src/launch.ts";
import { forgetSession, getModels } from "../plugin/src/status.ts";
import { fakeModel, fill, sandbox, session, until, type Step } from "./harness.ts";

let model: ReturnType<typeof fakeModel>;
let box: ReturnType<typeof sandbox>;
let open: ReturnType<typeof session>[];
let answer: (body: any) => Step | undefined;

beforeEach(() => {
  answer = () => undefined;
  model = fakeModel((body) => answer(body));
  box = sandbox();
  fill(box, { baseUrl: model.url });
  open = [];
});
afterEach(async () => {
  await Promise.all(open.map((s) => s.kernel.dispose?.()));
  model.stop();
  box.remove();
});

function start(overrides: Parameters<typeof session>[1] = {}) {
  const s = session(box, { model: "org/m1", sessionId: "store-id", ...overrides });
  open.push(s);
  return s;
}
const asked = (at = -1) => JSON.stringify(model.requests.at(at)!.body.messages);
const times = (text: string, part: string) => text.split(part).length - 1;
const removed = (s: ReturnType<typeof session>, id: string) => s.events.some((e) => e.type === "itemRemoved" && e.id === id);
const shown = (s: ReturnType<typeof session>, id: string) => s.events.some((e) => e.type === "itemUpserted" && e.id === id && e.item?.t === "user");
const say = (s: ReturnType<typeof session>, id: string, text: string, extra: object = {}) => s.kernel.send({ id, text, ...extra }, s.kernelEmit);
const slowTool: Step = { tool: "bash", args: { command: "sleep 1.5; echo done" } };

test("after a rewind the model gets what was kept, once, and nothing taken back", async () => {
  const first = start();
  await first.send("KEPT-ONE");
  await first.send("REWOUND-TWO");
  await first.kernel.dispose!();
  // As the host goes on after a rewind: the same sessionId, no resume, the kept part in a note.
  const second = start();
  await second.send("AFTER-REWIND", { notes: ["KEPT-ONE"] });
  for (const [part, n] of [["KEPT-ONE", 1], ["REWOUND-TWO", 0], ["AFTER-REWIND", 1]] as const) expect(times(asked(), part)).toBe(n);
  const id = second.sessionId();
  expect(id).not.toBe("store-id");
  await second.kernel.dispose!();
  const third = start({ resume: { id, title: "", updatedAt: 0, cwd: box.cwd } });
  await third.send("RESUMED");
  expect(times(asked(), "AFTER-REWIND")).toBe(1);
  expect(asked()).not.toContain("REWOUND-TWO");
  await third.kernel.dispose!();
  await forgetSession(box.host, { sessionId: "store-id" });
  expect(conversationFiles(box.data, "store-id")).toEqual([]);
});

test("steer reaches the model after the running tool, follow_up once the agent is done, in one turn", async () => {
  model.steps.push(slowTool, { text: "steered" }, { text: "followed" });
  const s = start();
  const turn = s.send("GO");
  await until(() => s.events.some((e) => e.item?.t === "terminal"));
  await say(s, "later", "FOLLOW-ME");
  await say(s, "now", "STEER-ME", { now: true });
  expect(shown(s, "now") || shown(s, "later")).toBe(false);
  await turn;
  expect(model.requests.length).toBe(3);
  expect(asked(1)).toContain("STEER-ME");
  expect(asked(1)).not.toContain("FOLLOW-ME");
  expect(times(asked(2), "FOLLOW-ME")).toBe(1);
  expect(shown(s, "now") && shown(s, "later")).toBe(true);
  expect(s.events.filter((e) => e.type === "turnEnded").length).toBe(1);
});

test("a queued message is taken back alone; a cancel gives the rest back to the host unread", async () => {
  model.steps.push(slowTool);
  const s = start();
  const turn = s.send("GO");
  await until(() => s.events.some((e) => e.item?.t === "terminal"));
  await say(s, "a", "TAKEN-BACK");
  await say(s, "b", "GIVEN-BACK");
  expect(await s.kernel.cancelQueued!("a")).toBe(true);
  expect(await s.kernel.cancelQueued!("a")).toBe(false);
  await s.kernel.cancel!();
  expect((await turn).end.interrupted).toBe(true);
  expect(removed(s, "b") && !removed(s, "a")).toBe(true);
  await s.send("NEXT");
  expect(asked()).not.toContain("TAKEN-BACK");
  expect(asked()).not.toContain("GIVEN-BACK");
});

test("a command, or a message for another model, is left for a turn of its own", async () => {
  model.steps.push(slowTool);
  const s = start();
  const turn = s.send("GO");
  await until(() => s.events.some((e) => e.item?.t === "terminal"));
  await say(s, "c", "/compact");
  s.kernel.select!("model", "m2");
  await say(s, "m", "OTHER-MODEL");
  await turn;
  expect(removed(s, "c") && removed(s, "m")).toBe(true);
});

test("fork copies what came before a turn, and leaves the original as it was", async () => {
  const s = start();
  await s.send("ONE");
  await s.send("TWO");
  await s.send("THREE");
  const file = sessionFiles(box.data, s.sessionId())[0]!;
  const before = readFileSync(file, "utf8");
  const record = (await s.kernel.fork!({ before: "t2", title: "Forked" }))!;
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(readFileSync(record.path!, "utf8")).toContain("Forked");
  const copy = start({ resume: record });
  await copy.send("IN-FORK");
  expect(asked()).toContain("ONE");
  expect(asked()).not.toContain("TWO");
  await s.send("IN-ORIGINAL");
  for (const part of ["ONE", "TWO", "THREE"]) expect(asked()).toContain(part);
  expect(asked()).not.toContain("IN-FORK");
  expect(await s.kernel.fork!({ before: "unknown", title: "" })).toBeNull();
});

test("a message that joined a turn can be forked before", async () => {
  model.steps.push(slowTool);
  const s = start();
  const turn = s.send("GO");
  await until(() => s.events.some((e) => e.item?.t === "terminal"));
  await say(s, "j", "JOINED", { now: true });
  await turn;
  const copy = start({ resume: (await s.kernel.fork!({ before: "j", title: "" }))! });
  await copy.send("X");
  expect(asked()).toContain("GO");
  expect(asked()).not.toContain("JOINED");
});

test("clone copies all of the conversation", async () => {
  const s = start();
  await s.send("ONE");
  await s.send("TWO");
  const record = (await s.kernel.fork!({ title: "Cloned" }))!;
  expect(record.id).not.toBe(s.sessionId());
  const copy = start({ resume: record });
  await copy.send("IN-COPY");
  for (const part of ["ONE", "TWO", "IN-COPY"]) expect(times(asked(), part)).toBe(1);
});

test("agents work side by side with their own context, tools and edit hooks; their usage counts", async () => {
  let atOnce = 0;
  let most = 0;
  answer = (body) => {
    const all = JSON.stringify(body.messages);
    const results = body.messages.filter((m: any) => m.role === "tool").length;
    if (all.includes("MAIN-TASK")) return results ? { text: "main done" } : undefined;
    const name = all.includes("CHILD-A") ? "a" : "b";
    expect(body.tools.map((t: any) => t.function.name)).not.toContain("agent");
    return results ? { text: `answer-${name}` } : { tool: "write", args: { path: `${name}.txt`, content: name } };
  };
  model.steps.push({ tools: ["A", "B"].map((n) => ({ tool: "agent", args: { description: `Do ${n}`, prompt: `CHILD-${n}` } })) });
  const edited: string[] = [];
  const s = start({
    beforeEdit: async (path) => {
      edited.push(path);
      most = Math.max(most, ++atOnce);
      await Bun.sleep(1500);
      atOnce--;
    },
  });
  const turn = await s.send("MAIN-TASK");
  const agents = turn.items.filter((i) => i.t === "agent");
  expect(agents.map((a) => [a.description, a.status, a.result, a.toolUses, a.lastTool]).sort()).toEqual([
    ["Do A", "succeeded", "answer-a", 1, "write"],
    ["Do B", "succeeded", "answer-b", 1, "write"],
  ]);
  expect(most).toBe(2);
  expect(edited.sort()).toEqual([join(box.cwd, "a.txt"), join(box.cwd, "b.txt")]);
  expect(existsSync(join(box.cwd, "a.txt"))).toBe(true);
  expect(asked()).toContain("answer-a");
  expect(turn.end.usage.outputTokens).toBe(5 * model.requests.length);
}, 30_000);

test("cancel ends the agents too", async () => {
  answer = (body) => (JSON.stringify(body.messages).includes("MAIN-TASK") ? undefined : { hang: true });
  model.steps.push({ tool: "agent", args: { description: "Hang", prompt: "CHILD" } });
  const s = start();
  const turn = s.send("MAIN-TASK");
  await until(() => model.requests.length === 2);
  await s.kernel.cancel!();
  const { items, end } = await turn;
  expect(end.interrupted).toBe(true);
  expect(items.find((i) => i.t === "agent").status).toBe("failed");
});

test("a workspace without the Agent tool has no agents", async () => {
  const s = start({ workspace: { folders: [box.cwd], tools: ["Read"] } });
  await s.send("x");
  expect(model.requests[0]!.body.tools.map((t: any) => t.function.name)).toEqual(["read"]);
});

const windowOf = (turn: { events: any[] }) => turn.events.findLast((e) => e.type === "usage")?.usage.window;

test("every model offers all context sizes, the default first", async () => {
  fill(box, { baseUrl: model.url, models: "small=32000, m2" });
  const { defaultContexts, contextsByModel } = await getModels(box.host);
  expect(defaultContexts!.map((c) => c.id)).toEqual(["default", "200000", "256000", "300000", "400000", "500000", "800000", "1000000"]);
  expect(contextsByModel).toBeUndefined();
});

test("a picked context size holds from the next turn, and the default is the model's again", async () => {
  fill(box, { baseUrl: model.url, models: "m1=64000" });
  const s = start({ model: "m1", settings: { context: "400000" } });
  expect(windowOf(await s.send("ONE"))).toBe(400_000);
  expect(s.states.findLast((p) => p.contextSize)).toMatchObject({ contextSize: { selected: "400000" }, contextWindow: 400_000 });
  s.kernel.select!("context", "1000000");
  expect(windowOf(await s.send("TWO"))).toBe(1_000_000);
  s.kernel.select!("context", "default");
  expect(windowOf(await s.send("THREE"))).toBe(64_000);
  expect(s.states.findLast((p) => p.contextSize).contextSize.selected).toBe("default");
  for (const part of ["ONE", "TWO", "THREE"]) expect(times(asked(), part)).toBe(1);
});

test("pi compacts by the picked size: not in a large one, and at once when a smaller one is too full", async () => {
  const s = start({ settings: { context: "1000000" } });
  const long = "word ".repeat(30_000);
  model.steps.push({ text: "a", prompt: 40_000 }, { text: "b", prompt: 300_000 });
  await s.send(`FIRST ${long}`);
  const large = await s.send(`SECOND ${long}`);
  expect(large.notices).toEqual([]);
  s.kernel.select!("context", "200000");
  const small = await s.send("THIRD");
  expect(small.notices).toMatchObject([{ kind: "compaction", compaction: { auto: true } }]);
  expect(small.end.error).toBeUndefined();
  expect(asked()).toContain("THIRD");
});

test("a message sent after another size was picked is left for a turn of its own; picking the same is no change", async () => {
  model.steps.push(slowTool);
  const s = start();
  const turn = s.send("GO");
  await until(() => s.events.some((e) => e.item?.t === "terminal"));
  s.kernel.select!("context", "default");
  await say(s, "same", "SAME");
  s.kernel.select!("context", "400000");
  await say(s, "other", "OTHER");
  await turn;
  expect(shown(s, "same") && !removed(s, "same")).toBe(true);
  expect(removed(s, "other")).toBe(true);
});

test("the context and each request are told as they happen, agents' and failed ones too", async () => {
  answer = (body) => (JSON.stringify(body.messages).includes("CHILD") && !JSON.stringify(body.messages).includes("MAIN-TASK") ? { text: "child", prompt: 300 } : undefined);
  model.steps.push(
    { tool: "agent", args: { description: "Look", prompt: "CHILD" }, prompt: 1000 },
    { text: "done", prompt: 2000 },
  );
  const s = start();
  const turn = await s.send("MAIN-TASK");
  const requests = s.events.filter((e: any) => e.type === "stats" && e.stats.request).map((e: any) => e.stats.request);
  expect(requests.map((r: any) => [r.usage.inputTokens, r.usage.outputTokens, r.status, r.agent?.task])).toEqual([
    [1000, 5, "ok", undefined],
    [300, 5, "ok", "Look"],
    [2000, 5, "ok", undefined],
  ]);
  for (const r of requests) expect(r.durationMs).toBeGreaterThanOrEqual(r.firstTokenMs ?? 0);
  // The turn's total is that of its requests.
  expect(turn.end.usage.inputTokens).toBe(3300);
  // The first count comes before the turn is over, and is of the conversation, not of its agent.
  const held = s.events.filter((e: any) => e.type === "usage").map((e: any) => e.usage.used);
  expect(held[0]).toBe(1005);
  expect(held.at(-1)).toBe(2005);
  expect(held).not.toContain(305);
  expect(await s.kernel.contextUsage!()).toMatchObject({ maxTokens: 100_000, totalTokens: 2005 });
});

test("a conversation opened again knows its context before its next turn", async () => {
  model.steps.push({ text: "a", prompt: 7000 });
  const first = start();
  await first.send("ONE");
  const id = first.states.findLast((p) => p.sessionId)!.sessionId!;
  await first.kernel.dispose!();
  const again = start({ resume: { id } } as any);
  expect(await again.kernel.contextUsage!()).toMatchObject({ maxTokens: 100_000, totalTokens: 7005 });
});
