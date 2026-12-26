import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { chosenBash } from "../plugin/src/shell.ts";
import { getStatus } from "../plugin/src/status.ts";
import { fakeModel, fill, sandbox, session } from "./harness.ts";

// The BaoCode Bash of this machine's BaoCode; the tests that run it need one.
const installed = chosenBash(join(process.env.APPDATA ?? "", "baocode"));
const real = installed?.bao ? installed.path : undefined;
const windows = process.platform === "win32";

let model: ReturnType<typeof fakeModel>;
let box: ReturnType<typeof sandbox>;
beforeEach(() => {
  model = fakeModel();
  box = sandbox();
  fill(box, { baseUrl: model.url });
});
afterEach(() => {
  model.stop();
  box.remove();
});

const settings = (text: string) => {
  mkdirSync(join(box.data, "User"), { recursive: true });
  writeFileSync(join(box.data, "User", "settings.json"), text);
};
function install(version: string, from?: string): string {
  const path = join(box.data, "tools", "bash-exe", version, "bash.exe");
  mkdirSync(dirname(path), { recursive: true });
  if (!from) writeFileSync(path, "");
  else copyFileSync(from, path);
  writeFileSync(join(box.data, "tools", "bash-exe", "installed.json"), JSON.stringify({ version }));
  return path;
}

test.if(windows)("follows the shell picked in BaoCode", () => {
  const chosen = () => chosenBash(box.data);
  expect(chosen()).toBeNull();
  const path = install("0.4.0");
  expect(chosen()).toEqual({ path, bao: "0.4.0" });
  settings('{\n  // "commandLine.shell": "gitBash",\n  "commandLine.shell": "baoBash",\n}');
  expect(chosen()?.bao).toBe("0.4.0");
  for (const other of ["gitBash", "cmd", "powershell"]) {
    settings(JSON.stringify({ a: 1, "commandLine.shell": other }, null, 2));
    expect(chosen()).toBeNull();
  }
  settings(JSON.stringify({ "commandLine.shell": "custom", "commandLine.shellPath": path }, null, 2));
  expect(chosen()).toEqual({ path });
  settings(JSON.stringify({ "commandLine.shell": "custom", "commandLine.shellPath": "C:\\Windows\\System32\\cmd.exe" }));
  expect(chosen()).toBeNull();
  settings("");
  rmSync(path);
  expect(chosen()).toBeNull();
  expect(chosenBash(box.data, "linux")).toBeNull();
});

test.if(Boolean(real))("pi runs its commands in BaoCode Bash, and in another from the next turn", async () => {
  const path = install("0.4.0", real);
  const s = session(box);
  const run = async (command: string) => {
    model.steps.push({ tool: "bash", args: { command } }, { text: "done" });
    const turn = await s.send("go");
    expect(turn.tools[0].status).toBe("succeeded");
    return String(turn.tools[0].output);
  };
  const slashes = (text: string) => text.replaceAll("\\", "/").toLowerCase();
  // Its own tools, a path of each kind, and what is longer than a command line may be cut to.
  const long = "数".repeat(6000);
  const output = await run(`echo "$BASH"; type -t rg jq; pwd; printf '%s' '{"a":"中文"}' | jq -r .a; x='${long}'; echo "len=\${#x}"; echo 'back\\\\slash $HOME'`);
  expect(slashes(output)).toContain(slashes(path));
  expect(output).toContain("builtin\nbuiltin");
  expect(slashes(output)).toContain(slashes(box.cwd));
  expect(output).toContain("中文");
  expect(output).toContain("len=6000");
  expect(output).toContain("back\\\\slash $HOME");
  expect(JSON.stringify(model.requests[0]!.body.messages)).toContain("BaoCode Bash");
  const row = async () => JSON.stringify((await getStatus(box.host)).cards[0]!.rows);
  expect(await row()).toContain("BaoCode Bash 0.4.0");

  // Updated by BaoCode while the conversation is open.
  const next = install("0.4.1", real);
  expect(slashes(await run('echo "$BASH"'))).toContain(slashes(next));
  settings('{ "commandLine.shell": "gitBash" }');
  const git = await run('echo "$BASH"; uname -s');
  expect(slashes(git)).not.toContain("bash-exe");
  expect(JSON.parse(readFileSync(join(box.data, "agent", "settings.json"), "utf8")).shellPath).toBeUndefined();
  expect(JSON.stringify(model.requests.at(-1)!.body.messages[0])).not.toContain("BaoCode Bash");
  expect(model.requests.at(-1)!.body.messages.length).toBeGreaterThan(6); // The conversation went on.
  await s.kernel.dispose!();
}, 60_000);

test.if(Boolean(real))("a command in BaoCode Bash is ended with the turn", async () => {
  install("0.4.0", real);
  const s = session(box);
  model.steps.push({ tool: "bash", args: { command: "sleep 3; echo late > late.txt" } });
  const turn = s.send("go");
  while (!s.events.some((e) => e.item?.t === "tool" || e.item?.t === "terminal")) await Bun.sleep(50);
  await Bun.sleep(700);
  const started = Date.now();
  await s.kernel.cancel!();
  await turn;
  expect(Date.now() - started).toBeLessThan(2500);
  await Bun.sleep(3500);
  expect(existsSync(join(box.cwd, "late.txt"))).toBe(false);
  await s.kernel.dispose!();
}, 30_000);

test("a settings file a power cut filled with zeros is written anew", async () => {
  const model = fakeModel();
  const file = join(box.data, "agent", "settings.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, Buffer.alloc(106));
  fill(box, { baseUrl: model.url });
  const s = session(box, { model: "org/m1" });
  try {
    const turn = await s.send("hi");
    expect(turn.notices).toEqual([]);
    expect(turn.text).toBe("ok");
    JSON.parse(readFileSync(file, "utf8"));
  } finally {
    await s.kernel.dispose!();
    model.stop();
  }
});
