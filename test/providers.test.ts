import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import pkg from "../plugin/package.json";
import { findModel, readProviders, SLOTS } from "../plugin/src/settings.ts";
import { getModels, getStatus, runAction } from "../plugin/src/status.ts";
import { fakeModel, sandbox, session } from "./harness.ts";

let one: ReturnType<typeof fakeModel>;
let two: ReturnType<typeof fakeModel>;
let box: ReturnType<typeof sandbox>;
beforeAll(() => {
  one = fakeModel();
  two = fakeModel();
});
afterAll(() => {
  one.stop();
  two.stop();
});
beforeEach(() => {
  box = sandbox();
  one.requests.length = two.requests.length = two.steps.length = 0;
  box.host.config = { baseUrl: one.url, models: "same, a", baseUrl2: two.url, models2: "same, b", name2: "Second" };
  box.host.secrets = { apiKey: "k1", apiKey2: "k2" };
});
afterEach(() => box.remove());

test("the settings have the fields of every provider, each key a secret", () => {
  const fields = pkg.baocode.configSchema as Record<string, any>;
  for (let slot = 1; slot <= SLOTS; slot++) {
    const n = slot === 1 ? "" : slot;
    for (const name of ["name", "protocol", "baseUrl", "apiKey", "models", "bearer"]) expect(fields[name + n]?.group.zh).toBe(`供应商 ${slot}`);
    expect(fields["apiKey" + n].secret).toBe(true);
  }
});

test("lists the models by provider, and one conversation goes from one to the other", async () => {
  const { models, effortsByModel } = await getModels(box.host);
  expect(models.map((m) => [m.id, m.label, m.group?.label])).toEqual([
    ["same", "same", new URL(one.url).host], ["a", "a", new URL(one.url).host],
    ["2:same", "same", "Second"], ["2:b", "b", "Second"],
  ]);
  expect(Object.keys(effortsByModel!)).toEqual(["same", "a", "2:same", "2:b"]);
  const s = session(box, { model: "same" });
  await s.send("FIRST");
  await s.kernel.select!("model", "2:same");
  const turn = await s.send("next");
  await s.kernel.dispose!();
  expect(turn.text).toBe("ok");
  expect(one.requests.map((r) => r.auth)).toEqual(["Bearer k1"]);
  expect(two.requests.map((r) => [r.auth, r.body.model])).toEqual([["Bearer k2", "same"]]);
  expect(JSON.stringify(two.requests[0]!.body.messages)).toContain("FIRST");
});

test("one that is not finished says so and leaves the others alone", async () => {
  delete box.host.secrets.apiKey2;
  expect(readProviders(box.host).map((p) => [p.slot, !!p.provider])).toEqual([[1, true], [2, false]]);
  expect(() => findModel(box.host, "2:b")).toThrow("API key");
  expect(findModel(box.host, "a").id).toBe("a");
  // Only the second filled in: it is the default, and the first is not asked for.
  box.host.config = { baseUrl2: two.url, models2: "b" };
  box.host.secrets = { apiKey2: "k2" };
  expect(readProviders(box.host).map((p) => p.slot)).toEqual([2]);
  expect(findModel(box.host, undefined)).toMatchObject({ id: "b", provider: { key: "k2" } });
});

test("tests each provider, and tells when pi is the newest", async () => {
  const { cards, version, latestVersion } = await getStatus(box.host);
  expect(cards.map((c) => c.actions?.[0]?.id)).toEqual(["install", "test", "test-2"]);
  expect(JSON.stringify(cards[0]!.actions)).toContain(latestVersion === null ? "更新" : latestVersion === version ? "重新安装" : `更新到 ${latestVersion}`);
  expect(await runAction(box.host, "test-2", new AbortController().signal)).toMatchObject({ ok: true });
  expect([one.requests.length, two.requests.length]).toEqual([0, 1]);
});
