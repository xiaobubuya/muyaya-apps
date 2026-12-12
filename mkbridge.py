#!/usr/bin/env python3
import io

def read(p):
    with io.open(p, 'r', encoding='utf-8') as f: return f.read()
def write(p, s):
    with io.open(p, 'w', encoding='utf-8') as f: f.write(s)

UI = 'crates/ui-egui/src/lib.rs'
WEB = 'apps/photocraft-web/src/web.rs'
THEME = 'crates/ui-egui/src/theme.rs'

# ---- ui-egui: safe command queue + result callback (no unsafe, no js_sys) ----
bridge_helpers = '''
// ── AI command bridge: safe queue + result callback ──
// ui-egui has no js_sys/wasm-bindgen and forbids unsafe, so it only keeps a plain Rust queue
// of requests and invokes a callback (registered by web.rs) with the JSON result after running
// each command on the LIVE session inside logic(). web.rs wraps that in a JS Promise.
thread_local! {
    static AI_CTX: std::cell::RefCell<Option<egui::Context>> = std::cell::RefCell::new(None);
    static AI_HAS_DOC: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static AI_REQ: std::cell::RefCell<Vec<(u64, String, String)>> = std::cell::RefCell::new(Vec::new());
    static AI_CB: std::cell::RefCell<Option<Box<dyn Fn(u64, String)>>> = std::cell::RefCell::new(None);
}

/// Register the JS-side resolver callback (called once from web.rs).
pub fn ai_set_callback(cb: Box<dyn Fn(u64, String)>) {
    AI_CB.with(|c| *c.borrow_mut() = Some(cb));
}

/// Enqueue a command; the result is delivered to the callback with the same seq.
pub fn ai_submit(seq: u64, id: &str, params_json: &str) {
    AI_REQ.with(|q| q.borrow_mut().push((seq, id.to_string(), params_json.to_string())));
    ai_request_repaint();
}

/// Ask eframe to repaint so the queued command runs promptly.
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

# ---- ui-egui: publish ctx + drain queue at the top of logic() ----
publish = '''        // ── AI bridge: publish ctx, refresh doc flag, run queued commands on the live session ──
        AI_CTX.with(|c| {
            if c.borrow().is_none() {
                *c.borrow_mut() = Some(ctx.clone());
            }
        });
        AI_HAS_DOC.with(|r| r.set(self.session.active().is_some()));
        let ai_reqs: Vec<(u64, String, String)> = AI_REQ.with(|q| q.borrow_mut().drain(..).collect());
        for (ai_seq, ai_id, ai_params) in ai_reqs {
            let ai_out = match serde_json::from_str::<Value>(&ai_params) {
                Ok(params) => self.session.execute(&ai_id, params).map(|v| v.to_string()).map_err(|e| e.to_string()),
                Err(e) => Err(format!("Invalid JSON params: {e}")),
            };
            let ai_json = ai_out.unwrap_or_else(|e| format!("{{\\"error\\":{e:?}}}"));
            AI_CB.with(|c| {
                if let Some(cb) = c.borrow().as_ref() {
                    cb(ai_seq, ai_json);
                }
            });
        }
'''

# ---- web.rs: Promise-based exports (web.rs has js_sys / wasm_bindgen) ----
exports = '''
// ── AI Command Bridge exports (Promise + result callback; see photocraft_ui_egui::ai_*) ──
std::thread_local! {
    static AI_PROMISES: std::cell::RefCell<std::collections::HashMap<u64, js_sys::Function>> = std::cell::RefCell::new(std::collections::HashMap::new());
    static AI_SEQ: std::cell::Cell<u64> = const { std::cell::Cell::new(1) };
    static AI_HOOKED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[wasm_bindgen::prelude::wasm_bindgen]
pub fn execute_command(id: &str, params_json: &str) -> js_sys::Promise {
    if !AI_HOOKED.get() {
        photocraft_ui_egui::ai_set_callback(Box::new(|seq, json| {
            AI_PROMISES.with(|m| {
                if let Some(f) = m.borrow_mut().remove(&seq) {
                    let _ = f.call1(&wasm_bindgen::JsValue::UNDEFINED, &wasm_bindgen::JsValue::from_str(&json));
                }
            });
        }));
        AI_HOOKED.set(true);
    }
    let seq = AI_SEQ.get();
    AI_SEQ.set(seq + 1);
    let id = id.to_string();
    let params_json = params_json.to_string();
    js_sys::Promise::new(&mut move |resolve, _reject| {
        let f = resolve.clone();
        AI_PROMISES.with(|m| m.borrow_mut().insert(seq, f));
        photocraft_ui_egui::ai_submit(seq, &id, &params_json);
    })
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
ui = insert_after_line(ui, '    fn logic(&mut self, ctx: &egui::Context, frame: &mut eframe::Frame) {', publish, 'ui-drain')
write(UI, ui)

web = read(WEB)
web = insert_after_line(web, 'type Served = Arc<Mutex<ServedFonts>>;', exports, 'web-exports')
write(WEB, web)

th = read(THEME)
th = insert_before(th, '    // Named weights fall back to the default stack for missing glyphs.', han, 'theme-han')
write(THEME, th)

print('patched OK')
