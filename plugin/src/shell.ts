import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Bash {
  path: string;
  /** Its version when it is BaoCode Bash. */
  bao?: string;
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/**
 * The bash BaoCode has agents run commands in, on Windows: the pick of
 * Settings → General → Command Line, else BaoCode Bash where it is installed.
 * Plugins are not told of it, so it is read from where BaoCode keeps it. Null
 * leaves pi to find Git Bash: also for cmd and PowerShell, as pi's tool takes bash.
 */
export function chosenBash(dataDir: string, platform: string = process.platform): Bash | null {
  if (platform !== "win32") return null;
  const settings = readText(join(dataDir, "User", "settings.json"));
  // The file may have comments: only the two keys are looked for.
  const setting = (key: string): string | undefined => {
    const found = new RegExp(`^[\\s{,]*"${key.replaceAll(".", "\\.")}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`, "m").exec(settings);
    try {
      return found ? JSON.parse(found[1]!) : undefined;
    } catch {
      return undefined;
    }
  };
  const shell = setting("commandLine.shell");
  if (shell === "custom") {
    const path = setting("commandLine.shellPath")?.trim();
    return path && /(^|[\\/])(bash|sh)(\.exe)?$/i.test(path) && existsSync(path) ? { path } : null;
  }
  if (shell && shell !== "baoBash") return null;
  const root = join(dataDir, "tools", "bash-exe");
  const version = /"version"\s*:\s*"([\w.+-]+)"/.exec(readText(join(root, "installed.json")))?.[1];
  if (!version) return null;
  const path = join(root, version, "bash.exe");
  return existsSync(path) ? { path, bao: version } : null;
}

/** Puts the bash into the settings pi reads as it starts; pi's own choice when null. */
export function setShell(agentDir: string, bash: Bash | null): void {
  const file = join(agentDir, "settings.json");
  const text = readText(file);
  let settings: Record<string, unknown> = {};
  let damaged = false;
  try {
    if (text) settings = JSON.parse(text);
  } catch {
    damaged = true; // A power cut leaves zeros in it: written anew, as pi would not start with it.
  }
  const { shellPath, ...rest } = settings;
  if (!damaged && shellPath === bash?.path) return;
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify({ ...rest, ...(bash ? { shellPath: bash.path } : {}) }, null, 2));
  renameSync(`${file}.tmp`, file);
}

/** What BaoCode tells its other agents of BaoCode Bash. */
export const BAO_BASH_NOTE =
  "The shell is bash (BaoCode Bash), with the usual Unix tools built in: " +
  "`rg`, `grep`, `sed`, `awk`, `find`, `xargs`, `jq`, `tar`, `diff`, " +
  "`timeout`, `sha256sum`, the coreutils and more (`type -t NAME` says " +
  "`builtin` for one). Paths print as `C:/x` (`pwd`, `$PWD`, `$HOME`, " +
  "`realpath`); write them that way too, as bash and Windows programs " +
  "both read it. `C:\\x` and `/c/x` name the same file, `/tmp` is the " +
  "temporary folder, `cygpath -w`/`-u` converts, and " +
  '`PATH="$PATH:/c/tools"` adds a folder. Windows programs on the PATH ' +
  "run as usual and write UTF-8.";
