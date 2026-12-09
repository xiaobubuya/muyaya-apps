#!/usr/bin/env node
/**
 * PhotoCraft AI Command Bridge — apply to upstream source before build.
 *
 * Strategy: anchor-based insertion (not exact-string replacement).
 * Each anchor is a unique, stable line in the upstream source.
 * If an anchor is missing, the script exits with an error (no silent skip).
 *
 * What it does:
 *  1. Adds serde_json + futures-util to Cargo.toml [dependencies].
 *  2. Adds imports to web.rs.
 *  3. Adds AI Bridge globals (COMMAND_QUEUE, REPAINT, SESSION_READY) and
 *     #[wasm_bindgen] functions (execute_command, has_session, request_repaint).
 *  4. Registers the repaint callback + sets SESSION_READY in the start() closure.
 *  5. Processes the command queue in WebShell::logic().
 *
 * Why a command queue (not Rc<RefCell<Session>>):
 *  - Session is !Send, so Mutex<Session> is !Sync → cannot be in a static.
 *  - Rc<RefCell<Session>> is also !Sync → cannot be in a static.
 *  - The queue holds (String, Value, Arc<AtomicBool>, Arc<Mutex<Option<Result>>>)
 *    — all Send+Sync — so the static is valid on wasm32.
 *  - execute_command() is async: it pushes the request and yields; the eframe
 *    loop processes the queue on the next frame and resolves the Promise.
 */

const fs = require('fs');
const path = require('path');

const CARGO_TOML = 'apps/photocraft-web/Cargo.toml';
const WEB_RS = 'apps/photocraft-web/src/web.rs';
const INDEX_HTML = 'apps/photocraft-web/index.html';

function fatal(msg) {
  console.error(`❌ ${msg}`);
  process.exit(1);
}

function anchorReplace(code, anchor, insertion, label) {
  const idx = code.indexOf(anchor);
  if (idx === -1) {
    fatal(`Anchor not found: "${anchor.substring(0, 60)}..." (${label})`);
  }
  if (code.indexOf(anchor, idx + 1) !== -1) {
    fatal(`Anchor not unique: "${anchor.substring(0, 60)}..." (${label})`);
  }
  const end = idx + anchor.length;
  return code.slice(0, end) + insertion + code.slice(end);
}

function appendBefore(code, marker, block, label) {
  const idx = code.lastIndexOf(marker);
  if (idx === -1) {
    fatal(`Marker not found for prepend: "${marker.substring(0, 60)}..." (${label})`);
  }
  return code.slice(0, idx) + block + code.slice(idx);
}

// ── 1. Patch Cargo.toml ──────────────────────────────────────────────────────

const cargoPath = CARGO_TOML;
const cargoContent = fs.readFileSync(cargoPath, 'utf8');

// Check [dependencies] section (not [dev-dependencies])
const depSectionMatch = cargoContent.match(/\[dependencies\]([\s\S]*?)(?=\n\[|$)/);
const depSection = depSectionMatch ? depSectionMatch[1] : '';
const hasSerdeRuntime = depSection.includes('serde_json');
// 上游 2026-11 自带 serde_json，但 futures-util 仍需我们补（web.rs poll_fn 用）。
// 两者独立判断，别绑在一起——否则上游有 serde_json 时 futures-util 被漏加 → E0433。
const hasFuturesUtil = depSection.includes('futures-util') || depSection.includes('futures_util');

if (hasSerdeRuntime && hasFuturesUtil) {
  console.log('  ↳ Cargo.toml already has serde_json + futures-util in [dependencies]');
} else {
  // Insert after "log = { workspace = true }" inside [dependencies]
  const depAnchor = 'log = { workspace = true }';
  if (!cargoContent.includes(depAnchor)) {
    fatal('Cargo.toml anchor "log = { workspace = true }" not found');
  }
  const depIdx = cargoContent.indexOf(depAnchor);
  const depEnd = depIdx + depAnchor.length;
  let added = [];
  let newDeps = depAnchor;
  if (!hasSerdeRuntime) { newDeps += '\nserde_json = { workspace = true }'; added.push('serde_json'); }
  if (!hasFuturesUtil) { newDeps += '\nfutures-util = "0.3"'; added.push('futures-util'); }
  const patched = cargoContent.slice(0, depIdx) + newDeps + cargoContent.slice(depEnd);
  fs.writeFileSync(cargoPath, patched);
  console.log('  ↳ Added to Cargo.toml [dependencies]: ' + added.join(', '));
}

// ── 2. Patch web.rs ──────────────────────────────────────────────────────────

const webPath = WEB_RS;
let code = fs.readFileSync(webPath, 'utf8');

// 2a. Add imports after the `use std::sync::{Arc, Mutex, …};` line.
//     Upstream once had exactly `{Arc, Mutex};` but later added members
//     (e.g. `PoisonError`). Match the whole import line by prefix so the
//     anchor stays drift-tolerant instead of failing the build.
const importRe = /use std::sync::\{Arc, Mutex[^;]*;[\r\n]+/;
if (!importRe.test(code)) {
  fatal('web.rs import anchor "use std::sync::{Arc, Mutex...};" not found');
}
const newImports = `use std::sync::atomic::AtomicU32;
use std::task::{Context, Poll};
use futures_util::future::poll_fn;
use serde_json::Value;
use wasm_bindgen::prelude::wasm_bindgen;`;
const importIdx = code.search(importRe);
const importEnd = importIdx + code.match(importRe)[0].length;
code = code.slice(0, importEnd) + `\n${newImports}\n` + code.slice(importEnd);
console.log('  ↳ Added imports');

// 2b. Add globals after "type Served = Arc<Mutex<ServedFonts>>;"
const servedAnchor = 'type Served = Arc<Mutex<ServedFonts>>;';
if (!code.includes(servedAnchor)) {
  fatal('web.rs anchor "type Served = Arc<Mutex<ServedFonts>>;" not found');
}
const globalsBlock = `
// ============================================================
// AI Command Bridge: JS → engine command execution
// ============================================================

// Pending command pushed by JS, polled by WebShell::logic() each frame.
// The WakerSlot holds the async future's waker so the consumer can wake it
// after running the command (see execute_command for why this is required).
type WakerSlot = Arc<Mutex<Option<std::task::Waker>>>;
type PendingCommand = (String, Value, Arc<AtomicBool>, Arc<Mutex<Option<Result<Value, String>>>>, WakerSlot);

static COMMAND_QUEUE: Mutex<Vec<PendingCommand>> = Mutex::new(Vec::new());

// ── AI Bridge: 文档状态快照 ──
//
// 为什么不用 execute_command 读状态：那条路要排进队列、等下一帧 logic() 消费、
// 再靠 waker 唤醒 await 的 future。实测在 wasm 上这条异步链不稳定
// （wake 时会踩到 std::time panic，一 panic 整个 async 机制就废了，
//  之后所有命令都超时）。
//
// 改成"推"模式：logic() 每帧把文档状态写进这个全局字符串，JS 侧同步读，
// 零异步、零等待、零 waker。读不到就是上一帧的快照，对状态展示完全够用。
static STATE_SNAPSHOT: Mutex<String> = Mutex::new(String::new());
static REPAINT: Mutex<Option<Box<dyn Fn() + Send>>> = Mutex::new(None);
static SESSION_READY: AtomicBool = AtomicBool::new(false);

/// Check if the PhotoCraft session is ready for command execution.
#[wasm_bindgen]
pub fn has_session() -> bool {
    SESSION_READY.load(Ordering::Relaxed)
}

/// AI Bridge: 同步读取文档状态快照（JSON 字符串）。
///
/// 由 WebShell::logic() 每帧刷新，这里只是把最近一次的快照交出去。
/// 同步调用，不会排队、不会 await、不会触发 waker。
/// 文档还没打开时返回空串。
#[wasm_bindgen]
pub fn inspect_state() -> String {
    let s = STATE_SNAPSHOT.lock().unwrap_or_else(|e| e.into_inner());
    s.clone()
}

/// Execute a PhotoCraft command from JavaScript.
/// Async: pushes the request to the queue, yields, and the eframe loop
/// processes it on the next frame.
#[wasm_bindgen]
pub async fn execute_command(id: &str, params_json: &str) -> Result<String, String> {
    let params: Value = serde_json::from_str(params_json)
        .map_err(|e| format!("Invalid JSON params: {e}"))?;

    let done = Arc::new(AtomicBool::new(false));
    let result = Arc::new(Mutex::new(None));
    let waker_slot: WakerSlot = Arc::new(Mutex::new(None));

    COMMAND_QUEUE.lock().unwrap_or_else(|e| e.into_inner()).push((
        id.to_string(),
        params,
        done.clone(),
        result.clone(),
        waker_slot.clone(),
    ));

    // Wake the eframe loop. It only runs WebShell::logic() (which drains the
    // queue) when a frame is scheduled, so on an idle page — no pointer/key
    // events — this future would stay pending forever. Observed on the real
    // page: execute_command('prefs.get', …) never resolved until the user moved
    // the mouse. request_repaint() schedules that frame from JS side, but the
    // bridge should not depend on callers remembering to do it.
    if let Some(cb) = REPAINT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        cb();
    }

    // Poll until the eframe loop sets done.
    //
    // ⚠️ 这里必须把 waker 交出去。wasm 是单线程 executor，Poll::Pending 之后
    // 没有任何机制会自动重新 poll 这个 future —— 如果不保存 waker，future 就永久
    // pending（历史上就是这样：桥只能 fire-and-forget，"命令受理了"和"命令生效了"
    // 对不上，agent 无法确认改图结果）。
    //
    // 做法：pending 时把当前 waker 存进本命令自己的 waker_slot；消费端
    // （WebShell::logic()）done.store(true) 之后取出来 wake()，
    // executor 就会再 poll 一次，这次 done 为真，future 返回结果。
    poll_fn(|cx: &mut Context<'_>| {
        if done.load(Ordering::Relaxed) {
            Poll::Ready(())
        } else {
            *waker_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(cx.waker().clone());
            Poll::Pending
        }
    })
    .await;

    result
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
        .unwrap_or(Err("command produced no result".into()))
        .map(|v| v.to_string())
}

/// Trigger a UI repaint so eframe re-render the canvas.
#[wasm_bindgen]
pub fn request_repaint() {
    if let Some(cb) = REPAINT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        cb();
    }
}
`;
code = anchorReplace(code, servedAnchor, globalsBlock, 'globals');
console.log('  ↳ Added AI Bridge globals + #[wasm_bindgen] functions');

// 2c. Register repaint callback + SESSION_READY after app.set_theme()
// 上游 2026-11 重构主题系统：ThemeKind::Pro → AppTheme::pro()，锚点同步更新。
const setThemeAnchor = 'app.set_theme(&cc.egui_ctx, AppTheme::pro());';
if (!code.includes(setThemeAnchor)) {
  fatal('web.rs anchor "app.set_theme(&cc.egui_ctx, AppTheme::pro);" not found');
}
const repaintRegistration = `
                    // AI Bridge: register repaint callback + mark session ready
                    let ctx_clone = cc.egui_ctx.clone();
                    {
                        let cb: Box<dyn Fn() + Send> = Box::new(move || ctx_clone.request_repaint());
                        *REPAINT.lock().unwrap_or_else(|e| e.into_inner()) = Some(cb);
                    }
                    SESSION_READY.store(true, Ordering::Relaxed);`;
code = anchorReplace(code, setThemeAnchor, repaintRegistration, 'repaint registration');
console.log('  ↳ Added repaint callback + SESSION_READY');

// 2d. Process command queue in WebShell::logic()
// Insert at the start of logic(), before the dropped-files handling.
const logicAnchor = 'fn logic(&mut self, ctx: &egui::Context, frame: &mut eframe::Frame) {';
if (!code.includes(logicAnchor)) {
  fatal('web.rs anchor "fn logic(&mut self, ctx: &egui::Context, frame: &mut eframe::Frame) {" not found');
}
const queueProcessing = `        // AI Bridge: process queued commands from JS
        {
            let commands = {
                let mut queue = COMMAND_QUEUE.lock().unwrap_or_else(|e| e.into_inner());
                std::mem::take(&mut *queue)
            };
            let mut woken = false;
            for (id, params, done, result, waker_slot) in commands {
                let r = self.app.session.execute(&id, params).map_err(|e| e.to_string());
                *result.lock().unwrap_or_else(|e| e.into_inner()) = Some(r);
                done.store(true, Ordering::Relaxed);
                // Wake the awaiting execute_command() future so it observes the
                // result instead of staying pending forever (wasm is single-threaded,
                // nothing else will re-poll it).
                // 用 wake_by_ref() 而不是 wake()。
                //
                // wake() 会消费 waker（内部 take + drop），而 wasm 下某些 Waker 实现的
                // drop 会走到 std::time 路径 —— 实测 panic:
                //   "time not implemented on this platform"
                // 一旦 panic，整个 wasm 实例的 async 机制就失效：has_session 这类
                // 同步函数还能用，但所有 async 命令（layer.list / document.inspect /
                // 甚至 file.new）全部超时，界面看起来"命令发出去了但没反应"。
                //
                // wake_by_ref() 只借用不消费，完全避开 drop 路径。槽位不清空也没关系：
                // 被唤醒的 future 会重新 poll，poll 里会用新的 waker 覆盖旧值。
                {
                    let slot = waker_slot.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(w) = slot.as_ref() {
                        w.wake_by_ref();
                        woken = true;
                    }
                }
            }
            // The woken future resolves inside this same frame; request a repaint
            // so the UI reflects the command's visual effect.
            if woken {
                ctx.request_repaint();
            }
        }

        // AI Bridge: 刷新文档状态快照（供 JS 同步读取）
        //
        // 每帧读三个命令会拖慢渲染，改成每 12 帧（约 0.2 秒）刷新一次。
        // 状态展示对实时性要求不高，0.2 秒延迟完全够用。
        //
        // 注意：这里用 session.execute 直接同步执行，不排队、不等帧、不碰 waker。
        // 之前靠 execute_command 读状态的方案在 wasm 上会踩 std::time panic。
        {
            static SNAPSHOT_TICK: AtomicU32 = AtomicU32::new(0);
            let tick = SNAPSHOT_TICK.fetch_add(1, Ordering::Relaxed);
            if tick % 12 == 0 {
                let mut parts: Vec<String> = Vec::new();
                if let Ok(v) = self.app.session.execute("layer.list", serde_json::json!({"flat": true})) {
                    parts.push(format!("\\"layers\\":{}", v));
                }
                if let Ok(v) = self.app.session.execute("select.toWorkPath", serde_json::json!({"tolerance": 2})) {
                    parts.push(format!("\\"selection\\":{}", v));
                }
                if let Ok(v) = self.app.session.execute("document.inspect", serde_json::json!({})) {
                    parts.push(format!("\\"document\\":{}", v));
                }
                let snap = if parts.is_empty() { String::new() } else { format!("{{{}}}", parts.join(",")) };
                *STATE_SNAPSHOT.lock().unwrap_or_else(|e| e.into_inner()) = snap;
            }
        }
`;
code = anchorReplace(code, logicAnchor, `\n${queueProcessing}`, 'queue processing');
console.log('  ↳ Added command queue processing in WebShell::logic()');

fs.writeFileSync(webPath, code);
console.log('✅ AI Bridge modifications applied successfully!');

// ── 3. Patch index.html (Trunk template) ────────────────────────────────────
// Trunk overwrites index.html on every build, so manual edits to the deployed
// output are futile. Instead, we inject the bridge shim and ai-widget.js into
// the Trunk TEMPLATE — every build picks it up automatically.
//
// What we inject:
//   A) A module script (after the Trunk-generated script) that exposes
//      window.execute_command / has_session / request_repaint from
//      window.wasmBindings, and sets up window.photocraft.hasImage()
//      via has_session().
//
// Timing: the Trunk-generated module script uses top-level `await init()`, so
// window.wasmBindings is set asynchronously — a plain `if (window.wasmBindings)`
// check in our shim would always miss it (that is what the old version did,
// leaving every export undefined). The shim therefore waits for the
// TrunkApplicationStarted event that the generated script dispatches once wasm
// is ready.
//
// ai-widget.js is NOT injected here; the deploy step does that (see 3b).

const indexPath = INDEX_HTML;
const htmlContent = fs.readFileSync(indexPath, 'utf8');

// 3a) Inject bridge shim after the Trunk <link data-trunk> tag.
//     The link is replaced by Trunk with a generated module script; our
//     separate module script runs after it.
const trunkLinkAnchor = 'data-trunk';
if (!htmlContent.includes(trunkLinkAnchor)) {
  fatal('index.html anchor "data-trunk" not found');
}
const bridgeShim = `
<script type="module">
// pc-ui-language-preset: 引擎启动前预置界面语言。
//
// 引擎在启动时读 localStorage 的 photocraft.preferences（web.rs 的 load_prefs），
// 所以必须在 wasm init 之前把 interface.language 改掉。execute_command 那条路
// 走不通：命令要等 WebShell::logic() 消费队列，而新页面加载后没有交互就不产帧。
//
// 只在已有完整 preferences 时改（新用户结构未知，交给下方的命令路径）。
(function presetUiLanguage() {
    try {
        const KEY = 'photocraft.preferences';
        const raw = localStorage.getItem(KEY);
        // 新用户没有 prefs 也照样写：Preferences 结构体带 #[serde(default)]，
        // 缺失字段由引擎用默认值填充，所以 {"interface":{"language":"zh-hans"}} 合法。
        const prefs = raw ? JSON.parse(raw) : {};
        const cur = prefs && prefs.interface && prefs.interface.language;
        if (cur && cur !== 'auto') return; // 用户已显式选过，尊重它
        prefs.interface = prefs.interface || {};
        prefs.interface.language = 'zh-hans';
        localStorage.setItem(KEY, JSON.stringify(prefs));
        console.log('[i18n] 已在引擎启动前把界面语言设为简体中文');
    } catch (e) { /* localStorage 不可用或格式异常，忽略 */ }
})();
</script>

<script type="module">
// AI Bridge API shim: expose Trunk wasm-bindgen exports on window.
// The Trunk-generated script uses await init(), so wasmBindings is set
// asynchronously. Listen for TrunkApplicationStarted to guarantee order.
window.addEventListener('TrunkApplicationStarted', () => {
    const b = window.wasmBindings;
    if (b && typeof b.execute_command === 'function') window.execute_command = b.execute_command;
    if (b && typeof b.has_session === 'function') window.has_session = b.has_session;
    if (b && typeof b.request_repaint === 'function') window.request_repaint = b.request_repaint;
    // window.photocraft.hasImage() — ai-widget.js uses this to detect the editor.
    // Use has_session() (bridge API) instead of the old canvas.toDataURL() hack.
    window.photocraft = {
        hasImage: () => { try { return b.has_session ? b.has_session() : false; } catch(e) { return false; } },
        apiVersion: 'bridge'
    };
    initUiLanguage();
    // pc-ui-language: 界面语言默认简体中文。
    //
    // 为什么不 await execute_command：bridge 的 execute_command 用 poll_fn 轮询
    // 一个 AtomicBool，而 wasm 侧的 waker 不会重新 poll 它——实测该 Promise
    // 永久 pending（即使 request_repaint 也一样）。但命令本身会入队，并在
    // WebShell::logic() 下一次运行时执行。所以这里 fire-and-forget。
    //
    // 是否要设：直接读 localStorage 里的 preferences（引擎启动时也读它），
    // 避开命令队列；用户显式选过其它语言就不动。
    function initUiLanguage() {
        const PREF_KEY = 'photocraft.preferences';
        const isDefault = () => {
            try {
                const raw = localStorage.getItem(PREF_KEY);
                const prefs = raw ? JSON.parse(raw) : null;
                const cur = prefs && prefs.interface && prefs.interface.language;
                return !cur || cur === 'auto';
            } catch (e) {
                return true; // 读不出来就按默认处理，引擎会自己保底
            }
        };
        const apply = () => {
            if (!isDefault()) return;
            try {
                if (typeof window.execute_command !== 'function') return;
                window.execute_command('prefs.set', '{"path":"interface.language","value":"zh-hans"}');
                if (window.request_repaint) window.request_repaint();
                console.log('[i18n] 界面语言已设为简体中文');
            } catch (e) {
                console.warn('[i18n] 设置语言失败:', e);
            }
        };
        // 桥接就绪后先试一次（此时可能还没有帧，命令会等到下一次 logic）
        let tries = 25;
        const waitBridge = () => {
            if (typeof window.execute_command === 'function' && window.has_session && window.has_session()) {
                apply();
                return;
            }
            if (--tries > 0) setTimeout(waitBridge, 200);
        };
        setTimeout(waitBridge, 200);
        // 兜底：用户第一次交互必然产生帧，此时命令一定会被 logic() 消费
        ['pointerdown', 'keydown'].forEach((ev) =>
            window.addEventListener(ev, () => apply(), { once: true, passive: true }));
    }
});
</script>`;

// Check if the NEW shim (with TrunkApplicationStarted listener) is present.
// If not, inject it (removing any old shim first).
// pc-ui-language 标记用于识别"含默认中文"的新版 shim；旧 shim 会被替换掉。
const hasNewShim = htmlContent.includes('pc-ui-language');

if (!hasNewShim) {
  // Remove old shim if present (check for the exact script tag start)
  let workingHtml = htmlContent;
  const oldShimStart = workingHtml.indexOf('<script type="module">\n// AI Bridge API shim');
  if (oldShimStart !== -1) {
    const oldShimEnd = workingHtml.indexOf('</script>', oldShimStart) + '</script>'.length;
    if (oldShimEnd !== -1) {
      workingHtml = workingHtml.slice(0, oldShimStart) + workingHtml.slice(oldShimEnd);
      console.log('  ↳ Removed old AI Bridge API shim');
    }
  }
  
  // Inject the new shim after the data-trunk link
  const trunkIdx = workingHtml.indexOf(trunkLinkAnchor);
  const lineEnd = workingHtml.indexOf('\n', trunkIdx);
  if (lineEnd === -1) {
    fatal('index.html: could not find end of data-trunk line');
  }
  const patchedHtml = workingHtml.slice(0, lineEnd + 1) + bridgeShim + '\n' + workingHtml.slice(lineEnd + 1);
  fs.writeFileSync(indexPath, patchedHtml);
  console.log('  ↳ Injected new AI Bridge API shim (TrunkApplicationStarted listener)');
} else {
  console.log('  ↳ index.html already has new AI Bridge API shim (TrunkApplicationStarted)');
}

// 3b) ai-widget.js is deliberately NOT injected here.
//
// The widget script is injected by the deploy step into the BUILT index.html
// (.github/workflows/build-photocraft-wasm.yml) using a same-directory path:
//   <script src="ai-widget.js">
//
// Injecting it from the template as well produced a DUPLICATE tag: Trunk keeps
// an unresolvable <script src> as-is rather than dropping it, and the deploy
// step injected its own on top. ai-widget.js is a bare IIFE with no
// idempotency guard, so it ran twice — two floating balls stacked at the same
// coordinates, two WebSocket connections. One injector only.
console.log('  ↳ ai-widget.js: skipped (injected by the deploy step)');

// ── 4. Verification ──────────────────────────────────────────────────────────

const finalCode = fs.readFileSync(webPath, 'utf8');
const finalHtml = fs.readFileSync(indexPath, 'utf8');
const checks = [
  // web.rs checks
  ['serde_json::Value', 'serde_json import'],
  ['futures_util::future::poll_fn', 'poll_fn import'],
  ['COMMAND_QUEUE', 'command queue global'],
  ['SESSION_READY', 'session ready flag'],
  ['has_session', 'has_session() binding'],
  ['execute_command', 'execute_command() binding'],
  ['request_repaint', 'request_repaint() binding'],
  ['self.app.session.execute', 'queue processing in logic()'],
  // index.html checks
  ['AI Bridge API shim', 'bridge shim script in index.html'],
];

let allOk = true;
for (const [pattern, label] of checks) {
  // web.rs checks
  if (!finalCode.includes(pattern) && label !== 'bridge shim script in index.html') {
    console.error(`  ❌ MISSING: ${label} ("${pattern}")`);
    allOk = false;
  }
  // index.html checks
  if (!finalHtml.includes(pattern) && label === 'bridge shim script in index.html') {
    console.error(`  ❌ MISSING: ${label} ("${pattern}")`);
    allOk = false;
  }
}

if (!allOk) {
  fatal('Verification failed — some expected patterns are missing');
}
console.log('✅ All verification checks passed');
