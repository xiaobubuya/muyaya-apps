#!/usr/bin/env python3
import io, sys

def read(p):
    with io.open(p, 'r', encoding='utf-8') as f: return f.read()
def write(p, s):
    with io.open(p, 'w', encoding='utf-8') as f: f.write(s)

UI = 'crates/ui-egui/src/lib.rs'
WEB = 'apps/photocraft-web/src/web.rs'
THEME = 'crates/ui-egui/src/theme.rs'

# ---- ui-egui: shared-live-session bridge (synchronous, returns real results) ----
bridge_helpers = '''
// ── AI command bridge: share the live Session with JS via a raw pointer ──
// wasm32 is single-threaded. logic() publishes &mut self.session each frame; the JS
// execute_command() export (which runs BETWEEN frames, never while logic() runs) borrows it
// synchronously and returns the real command result. The pointer is never dereferenced while
// logic() holds &mut self, so there is no concurrent aliasing.
thread_local! {
    static AI_CTX: std::cell::RefCell<Option<egui::Context>> = std::cell::RefCell::new(None);
    static AI_HAS_DOC: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static AI_SESS: std::cell::Cell<*mut photocraft_engine::Session> = const { std::cell::Cell::new(std::ptr::null_mut()) };
}

/// Run a command on the live session synchronously; returns the JSON result string.
pub fn ai_exec(id: &str, params_json: &str) -> Result<String, String> {
    let ptr = AI_SESS.with(|c| c.get());
    if ptr.is_null() {
        return Err("no session yet".to_string());
    }
    let params: Value = serde_json::from_str(params_json).map_err(|e| format!("Invalid JSON params: {e}"))?;
    let s = unsafe { &mut *ptr };
    s.execute(id, params).map(|v| v.to_string()).map_err(|e| e.to_string())
}

/// Ask eframe to repaint so the UI reflects a command's effect.
pub fn ai_request_repaint() {
    AI_CTX.with(|c| {
        if let Some(ctx) = c.borrow().as_ref() {
            ctx.request_repaint();
        }
    });
}

/// Whether a document is currently open.
pub fn ai_has_session() -> bool {
    AI_HAS_DOC.with(|r| r.get())
}

'''

# ---- ui-egui: publish session pointer + ctx at the top of logic() ----
publish = '''        // Publish the live session + egui ctx to the JS AI bridge; refresh doc-open flag.
        AI_CTX.with(|c| {
            if c.borrow().is_none() {
                *c.borrow_mut() = Some(ctx.clone());
            }
        });
        AI_SESS.with(|p| p.set(std::ptr::from_mut(&mut self.session)));
        AI_HAS_DOC.with(|r| r.set(self.session.active().is_some()));
'''

# ---- web.rs: wasm_bindgen exports (synchronous, real results) ----
exports = '''
// ── AI Command Bridge exports (live-session; see photocraft_ui_egui::ai_*) ──
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn execute_command(id: &str, params_json: &str) -> Result<String, String> {
    let out = photocraft_ui_egui::ai_exec(id, params_json);
    photocraft_ui_egui::ai_request_repaint();
    out
}

#[wasm_bindgen::prelude::wasm_bindgen]
pub fn has_session() -> bool {
    photocraft_ui_egui::ai_has_session()
}

#[wasm_bindgen::prelude::wasm_bindgen]
pub fn request_repaint() {
    photocraft_ui_egui::ai_request_repaint();
}
'''

# ---- theme.rs: embed a CJK base font into the egui UI font stack ----
han = '''    // ── CJK UI fallback: embed a base Chinese font so egui chrome renders Han glyphs ──
    if let Some(han) = add(&mut fonts, "HanFallback", include_bytes!("../fonts/han.ttf")) {
        fonts.families.entry(FontFamily::Proportional).or_default().push(han.clone());
        fonts.families.entry(FontFamily::Monospace).or_default().push(han);
    }
'''

def insert_before(text, anchor, block, label):
    marker = block.strip().splitlines()[0].strip()
    if marker and marker in text:
        print('SKIP (already):', label); return text
    i = text.index(anchor)
    return text[:i] + block + text[i:]

def insert_after_line(text, anchor, block, label):
    marker = block.strip().splitlines()[0].strip()
    if marker and marker in text:
        print('SKIP (already):', label); return text
    i = text.index(anchor) + len(anchor)
    nl = text.index('\n', i)
    return text[:nl+1] + block + text[nl+1:]

ui = read(UI)
ui = insert_before(ui, 'pub struct PhotocraftApp {', bridge_helpers, 'ui-bridge-helpers')
ui = insert_after_line(ui, '    fn logic(&mut self, ctx: &egui::Context, frame: &mut eframe::Frame) {', publish, 'ui-publish')
write(UI, ui)

web = read(WEB)
web = insert_after_line(web, 'type Served = Arc<Mutex<ServedFonts>>;', exports, 'web-exports')
write(WEB, web)

th = read(THEME)
th = insert_before(th, '    // Named weights fall back to the default stack for missing glyphs.', han, 'theme-han')
write(THEME, th)

print('patched OK')
