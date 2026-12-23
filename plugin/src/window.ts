import { existsSync } from "node:fs";
import { join } from "node:path";
import { findExecutable, type KernelHostContext } from "@baocode/kernel-sdk";
import { LEVELS, sayIn } from "./settings.ts";

export interface ModelRow {
  id: string;
  enabled: boolean;
  /** Its context size and what its last test came to. */
  detail: string;
  failed?: boolean;
  /** Named in the settings form: switched off there only. */
  fixed?: boolean;
  /** Its effort levels, empty while not known; left out where they cannot be chosen. */
  levels?: string[];
  /** Whether the levels are the user's choice. */
  custom?: boolean;
}

export interface ModelsWindow {
  title: string;
  rows(): Promise<ModelRow[]>;
  toggle(model: string, enabled: boolean): Promise<void>;
  /** Null for pi's own. */
  setLevels(model: string, levels: string[] | null): Promise<void>;
  /** Is given what shows the rows anew, and undefined at the end. */
  watch(refresh: (() => void) | undefined): void;
}

/** A page that is reloaded is back sooner than this. */
const GONE_MS = 1500;
const OPEN_MS = 30_000;

/**
 * Shows the models in a small window of their own until it is closed. BaoCode's
 * dialogs for plugins hold one line of text, so this is a page of the plugin's,
 * on this machine only, in a browser window without an address bar.
 */
export async function showModels(ctx: KernelHostContext, view: ModelsWindow, signal: AbortSignal): Promise<void> {
  const say = sayIn(ctx.locale);
  const root = `/${crypto.randomUUID()}`;
  const pages = new Set<ReadableStreamDefaultController<string>>();
  const closed = Promise.withResolvers<void>();
  let timer = setTimeout(() => closed.reject(new Error(say("The window did not open.", "窗口没有打开。"))), OPEN_MS);
  const left = (page: ReadableStreamDefaultController<string>) => {
    if (!pages.delete(page) || pages.size > 0) return;
    clearTimeout(timer);
    timer = setTimeout(closed.resolve, GONE_MS);
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const origin = `http://127.0.0.1:${server.port}`;
      if (request.headers.get("host") !== origin.slice(7)) return new Response(null, { status: 404 });
      if (request.method === "GET" && pathname === root) return new Response(page(view.title, say), { headers: HEADERS });
      if (request.method === "GET" && pathname === `${root}/events`) {
        const rows = await view.rows();
        let own: ReadableStreamDefaultController<string>;
        const stream = new ReadableStream<string>({
          start(controller) {
            clearTimeout(timer);
            pages.add((own = controller));
            controller.enqueue(`data: ${JSON.stringify(rows)}\n\n`);
          },
          cancel: () => left(own),
        });
        request.signal.addEventListener("abort", () => left(own));
        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
      }
      if (request.method === "POST" && pathname === `${root}/toggle` && request.headers.get("origin") === origin) {
        const { id, enabled } = (await request.json()) as { id: string; enabled: boolean };
        await view.toggle(String(id), enabled === true);
        return Response.json(await view.rows());
      }
      if (request.method === "POST" && pathname === `${root}/levels` && request.headers.get("origin") === origin) {
        const { id, levels } = (await request.json()) as { id: string; levels: unknown };
        await view.setLevels(String(id), Array.isArray(levels) ? levels.map(String) : null);
        return Response.json(await view.rows());
      }
      return new Response(null, { status: 404 });
    },
  });
  const abort = () => closed.resolve();
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) return;
    view.watch(async () => {
      const data = `data: ${JSON.stringify(await view.rows())}\n\n`;
      for (const page of pages) page.enqueue(data);
    });
    await open(ctx, `http://127.0.0.1:${server.port}${root}`);
    await closed.promise;
    for (const page of pages) page.enqueue("event: close\ndata: 1\n\n");
    if (pages.size > 0) await Bun.sleep(200);
  } finally {
    view.watch(undefined);
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    await server.stop(true);
  }
}

async function open(ctx: KernelHostContext, url: string): Promise<void> {
  const command = appWindow(ctx.env, ctx.platform);
  if (command) {
    Bun.spawn([...command, `--app=${url}`], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true }).unref();
  } else if (!(await ctx.openUrl(url))) {
    throw new Error(sayIn(ctx.locale)("No browser could be opened.", "无法打开浏览器。"));
  }
}

/** Edge or Chrome, which can show a page as a window of its own; null when there is neither. */
export function appWindow(env: Record<string, string | undefined>, platform: string = process.platform): string[] | null {
  if (platform.startsWith("win")) {
    const has = (path: string) => [env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA].some((dir) => dir && existsSync(join(dir, path)));
    const name = has("Microsoft/Edge/Application/msedge.exe") ? "msedge" : has("Google/Chrome/Application/chrome.exe") ? "chrome" : null;
    // Through `start`, or a browser first started here would end with the plugin.
    return name && ["cmd.exe", "/d", "/c", "start", "", name];
  }
  if (platform === "darwin" || platform === "macos") {
    const name = ["Google Chrome", "Microsoft Edge"].find((app) => existsSync(`/Applications/${app}.app`));
    return name ? ["open", "-na", name, "--args"] : null;
  }
  for (const name of ["google-chrome", "chromium", "microsoft-edge"]) {
    const found = findExecutable(name, { env });
    if (found) return ["setsid", found];
  }
  return null;
}

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
};

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const page = (title: string, say: (en: string, zh: string) => string) => `<!doctype html>
<html lang="${say("en", "zh")}"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escape(title)} · ${say("Models", "模型列表")}</title>
<style>
/* The colours of BaoCode's dark theme: a plugin is not told which one is on. */
:root{color-scheme:dark;--bg:#1f1f1d;--card:#2d2d2b;--line:#3a3a37;--text:#ecebe6;--dim:#a3a19a;--accent:#e5b572;--knob:#1f1f1d;--off:#55534e;--bad:#e5867a;--hover:#353532}
*{box-sizing:border-box}
body{margin:0;height:100vh;display:flex;flex-direction:column;background:var(--bg);color:var(--text);font:13px/18px "Segoe UI","Microsoft YaHei UI",system-ui,sans-serif}
header{padding:18px 20px 12px}
h1{margin:0;font-size:16px;line-height:22px;font-weight:600}
#count{color:var(--dim);margin:2px 0 12px}
#search{width:100%;height:32px;padding:0 10px;border:1px solid var(--line);border-radius:7px;background:var(--card);color:inherit;font:inherit;outline:0}
#search:focus{border-color:var(--accent)}
#search::-webkit-search-cancel-button{filter:grayscale(1)}
main{flex:1;overflow:auto;scrollbar-width:thin;scrollbar-color:var(--off) transparent;scrollbar-gutter:stable;margin:0 20px 20px;border-radius:10px;background:var(--card)}
.row{border-top:1px solid var(--line)}
.row:first-child{border-top:0}
.row:hover{background:var(--hover)}
label{display:flex;align-items:center;gap:12px;min-height:42px;padding:8px 14px;cursor:pointer}
button{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer}
button:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:6px}
.effort{margin:-6px 14px 10px;color:var(--dim);font-size:12px;text-align:left}
.effort:hover{color:var(--text)}
.levels{display:flex;flex-wrap:wrap;gap:6px;margin:0 14px 12px}
.levels button{height:26px;padding:0 10px;border:1px solid var(--line);border-radius:7px;font-size:12px;color:var(--dim)}
.levels button[aria-pressed=true]{background:var(--accent);border-color:var(--accent);color:var(--knob)}
.levels button.auto{border-color:transparent}
.levels button.auto:hover{color:var(--text)}
.levels button:disabled{opacity:.45;cursor:default}
label.fixed{cursor:default}
.id{flex:1;min-width:0;overflow-wrap:anywhere}
.detail{color:var(--dim);font-size:12px;white-space:nowrap}
.failed{color:var(--bad)}
input[type=checkbox]{appearance:none;flex:none;width:32px;height:18px;margin:0;border-radius:9px;background:var(--off);position:relative;cursor:inherit;transition:background .12s}
input[type=checkbox]::after{content:"";position:absolute;left:2px;top:2px;width:14px;height:14px;border-radius:50%;background:var(--knob);transition:left .12s}
input[type=checkbox]:checked{background:var(--accent)}
input[type=checkbox]:checked::after{left:16px}
input[type=checkbox]:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
input:disabled{opacity:.55}
.none{padding:28px 14px;text-align:center;color:var(--dim)}
</style>
<header><h1>${escape(title)}</h1><div id="count" role="status"></div>
<input id="search" type="search" autofocus spellcheck="false" autocomplete="off" placeholder="${say("Search model IDs", "搜索模型 ID")}" aria-label="${say("Search model IDs", "搜索模型 ID")}"></header>
<main id="list"></main>
<script>
const zh=${say("false", "true")},root=location.pathname,list=document.getElementById("list"),search=document.getElementById("search"),count=document.getElementById("count");
const levels=${JSON.stringify(LEVELS)},open=new Set();
let rows=[],over=false;
const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e};
function draw(){
  const words=search.value.trim().toLowerCase(),found=rows.filter(r=>r.id.toLowerCase().includes(words)),on=rows.filter(r=>r.enabled).length;
  count.textContent=(zh?"已启用 "+on+" 个，共 "+rows.length+" 个":on+" of "+rows.length+" enabled")+(words?(zh?"，找到 "+found.length+" 个":", "+found.length+" found"):"");
  const focus=document.activeElement?.dataset?.key;
  list.replaceChildren(...found.map(r=>{
    const row=el("div","row"),line=el("label",r.fixed?"fixed":""),box=el("input");
    box.type="checkbox";box.setAttribute("role","switch");box.checked=r.enabled;box.disabled=Boolean(r.fixed)||over;box.dataset.key="on "+r.id;
    box.onchange=()=>toggle(r,box.checked);
    line.append(el("span","id",r.id),el("span","detail"+(r.failed?" failed":""),r.detail),box);
    row.append(line);
    if(r.enabled&&r.levels)row.append(...effort(r));
    return row}));
  if(!found.length)list.append(el("div","none",zh?"没有匹配的模型":"No model matches"));
  if(focus)[...list.querySelectorAll("[data-key]")].find(b=>b.dataset.key===focus)?.focus();
}
function effort(r){
  const shown=open.has(r.id),head=el("button","effort",(zh?"思考强度：":"Effort: ")+(r.custom?r.levels.join(" / "):(zh?"自动":"automatic")+(r.levels.length?" · "+r.levels.join(" / "):""))+(shown?"  ▴":"  ▾"));
  head.type="button";head.dataset.key="effort "+r.id;head.setAttribute("aria-expanded",shown);
  head.onclick=()=>{shown?open.delete(r.id):open.add(r.id);draw()};
  if(!shown)return[head];
  const box=el("div","levels");
  for(const level of levels){
    const on=r.levels.includes(level),b=el("button","",level);
    b.type="button";b.dataset.key=level+" "+r.id;b.setAttribute("aria-pressed",on);b.disabled=over||(on&&r.levels.length===1);
    b.onclick=()=>choose(r,levels.filter(l=>l===level?!on:r.levels.includes(l)));
    box.append(b)}
  if(r.custom){const b=el("button","auto",zh?"恢复自动":"Automatic");b.type="button";b.disabled=over;b.onclick=()=>choose(r,null);box.append(b)}
  return[head,box]}
const post=async(path,body)=>{const r=await fetch(root+path,{method:"POST",body:JSON.stringify(body)});if(!r.ok)throw 0;return r.json()};
const unsaved=()=>{if(!over)count.textContent=zh?"没有保存成功，请重试":"Not saved, try again"};
async function choose(r,next){
  const before=[r.levels,r.custom];
  if(next){r.levels=next;r.custom=true;draw()}
  try{rows=await post("/levels",{id:r.id,levels:next});draw()}
  catch{[r.levels,r.custom]=before;draw();unsaved()}
}
async function toggle(row,enabled){
  row.enabled=enabled;draw();
  try{rows=await post("/toggle",{id:row.id,enabled});draw()}
  catch{row.enabled=!enabled;draw();unsaved()}
}
function end(){over=true;events.close();draw();search.disabled=true;count.textContent=zh?"已结束，可以关闭这个窗口":"Done: this window can be closed"}
const events=new EventSource(root+"/events");
events.onmessage=e=>{rows=JSON.parse(e.data);draw()};
events.addEventListener("close",()=>{end();window.close()});
events.onerror=()=>{if(events.readyState===2)end()};
search.oninput=()=>{list.scrollTop=0;draw()};
addEventListener("keydown",e=>{if(e.key==="Escape"){if(search.value){search.value="";draw()}else window.close()}});
if(matchMedia("(display-mode: standalone)").matches)resizeTo(560,Math.min(780,screen.availHeight));
</script></html>`;
