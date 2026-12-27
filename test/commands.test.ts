import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expandCommand } from "../plugin/src/commands.ts";
import { fakeModel, fill, sandbox, session } from "./harness.ts";

let box: ReturnType<typeof sandbox>;
beforeEach(() => void (box = sandbox()));
afterEach(() => box.remove());

function skill(name: string, body: string, more: object = {}) {
  const dir = join(box.root, name.replace(":", "-"));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "SKILL.md");
  writeFileSync(path, `---\r\nname: ${name}\r\ndescription: D\r\n---\r\n${body}`);
  return { name, description: "D", path, isSkill: true, ...more };
}
const briefOf = (...commands: any[]): any => ({ files: [], skills: [], commands });

test("the user's skills are in the menu before pi starts, and reach the model when called", async () => {
  const model = fakeModel();
  fill(box, { baseUrl: model.url });
  const brief = briefOf(skill("tavily:search", "SEARCH-BODY", { argumentHint: "[query]" }), skill("compact", "HIDDEN"));
  const s = session(box, { model: "org/m1", brief });
  try {
    const names = () => s.states.findLast((p) => p.commands).commands.map((c: any) => c.name);
    expect(names()).toEqual(["compact", "tavily:search"]);
    expect(s.states[0].commands[1]).toEqual({ name: "tavily:search", description: "D", argumentHint: "[query]" });
    await s.send("/tavily:search two words", { notes: ["NOTE"] });
    expect(names()).toContain("tavily:search");
    const sent = JSON.stringify(model.requests.at(-1)!.body.messages);
    for (const part of ["SEARCH-BODY", "ARGUMENTS: two words", "Base directory for this skill", "NOTE"]) expect(sent).toContain(part);
    expect(sent).not.toContain("description: D");
  } finally {
    await s.kernel.dispose!();
    model.stop();
  }
});

test("a command's places are filled in once, and what is no command stays as it is", () => {
  const command = skill("c", "all=$ARGUMENTS one=$1 nine=$9 zero=$ARGUMENTS[0] ${CLAUDE_SESSION_ID}", { isSkill: false });
  const brief = briefOf(command);
  expect(expandCommand('/c "a b" $1&', brief, "S")).toBe('all="a b" $1& one=a b nine=$9 zero=a b S');
  expect(expandCommand("/C:/some/file", brief, "S")).toBeNull();
  expect(expandCommand("say /c", brief, "S")).toBeNull();
  expect(expandCommand("/c", { ...brief, ownPrompt: true }, "S")).toBeNull();
});
