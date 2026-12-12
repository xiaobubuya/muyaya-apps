#!/usr/bin/env python3
import sys, io

def read(p):
    with io.open(p, 'r', encoding='utf-8') as f: return f.read()
def write(p, s):
    with io.open(p, 'w', encoding='utf-8') as f: f.write(s)

UI = 'crates/ui-egui/src/lib.rs'
WEB = 'apps/photocraft-web/src/web.rs'

# ---- ui-egui: module-level bridge helpers ----
bridge_helpers = '''
// ── AI command bridge: JS → live Session via a per-frame command queue ──
// wasm32 is single-threaded; thread_local RefCell is safe. Commands enqueued from the
// #[wasm_bindgen] exports in web.rs are drained at the top of PhotocraftApp::logic() and run
// on the app's OWN live session, so edits hit the visible document.
thread_local! {
    static AI_CMDS: std::cell::RefCell<std::collections::VecDeque<(String, String)>> =
        std::cell::RefCell::new(std::collections::VecDeque::new());
    static AI_CTX: std::cell::RefCell<Option<egui::Context>> =
        std::cell::RefCell::new(None);
    static AI_HAS_DOC: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Enqueue a command (id + raw JSON params) to run on the live session next frame.
pub fn ai_enqueue_command(id: &str, params_json: &str) {
    AI_CMDS.with(|q| q.borrow_mut().push_back((id.to_string(), params_json.to_string())));
    ai_request_repaint();
}

/// Ask eframe to repaint so a queued command is processed promptly.
pub fn ai_request_repaint() {
    AI_CTX.with(|c| {
        if let Some(ctx) = c.borrow().as_ref() {
            ctx.request_repaint();
        }
    });
}

/// Whether a document is currently open (mirrors the old bridge's has_session()).
pub fn ai_has_session() -> bool {
    AI_HAS_DOC.with(|r| r.get())
}

'''

# ---- ui-egui: drain inside logic() ----
drain = '''        // Drain AI bridge commands onto the live session before this frame renders.
        AI_CTX.with(|c| {
            if c.borrow().is_none() {
                *c.borrow_mut() = Some(ctx.clone());
            }
        });
        loop {
            let next = AI_CMDS.with(|q| q.borrow_mut().pop_front());
            match next {
                Some((id, params_json)) => {
                    if let Ok(params) = serde_json::from_str::<Value>(&params_json) {
                        let _ = self.session.execute(&id, params);
                    }
                }
                None => break,
            }
        }
        AI_HAS_DOC.with(|r| r.set(self.session.active().is_some()));
'''

# ---- web.rs: wasm_bindgen exports ----
exports = '''
// ── AI Command Bridge exports (queue-based; see photocraft_ui_egui::ai_*) ──
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn execute_command(id: &str, params_json: &str) -> Result<String, String> {
    photocraft_ui_egui::ai_enqueue_command(id, params_json);
    Ok("ok".to_string())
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

def insert_before(text, anchor, block, label):
    if block.strip().splitlines()[0].strip() in text:
        print('SKIP (already):', label); return text
    i = text.index(anchor)
    return text[:i] + block + text[i:]

def insert_after_line(text, anchor, block, label):
    if block.strip().splitlines()[0].strip() in text:
        print('SKIP (already):', label); return text
    i = text.index(anchor) + len(anchor)
    # ensure we're at end of that line
    nl = text.index('\n', i)
    return text[:nl+1] + block + text[nl+1:]

ui = read(UI)
ui = insert_before(ui, 'pub struct PhotocraftApp {', bridge_helpers, 'ui-bridge-helpers')
ui = insert_after_line(ui, '    fn logic(&mut self, ctx: &egui::Context, frame: &mut eframe::Frame) {', drain, 'ui-drain')
write(UI, ui)

web = read(WEB)
web = insert_after_line(web, 'type Served = Arc<Mutex<ServedFonts>>;', exports, 'web-exports')
write(WEB, web)

# ---- theme.rs: embed a CJK base font into the egui UI font stack ----
THEME = 'crates/ui-egui/src/theme.rs'
han = '''    // ── CJK UI fallback: embed a base Chinese font so egui chrome renders Han glyphs ──
    if let Some(han) = add(&mut fonts, "HanFallback", include_bytes!("../fonts/han.ttf")) {
        fonts.families.entry(FontFamily::Proportional).or_default().push(han.clone());
        fonts.families.entry(FontFamily::Monospace).or_default().push(han);
    }
'''
th = read(THEME)
th = insert_before(th, '    // Named weights fall back to the default stack for missing glyphs.', han, 'theme-han')
write(THEME, th)

print('patched OK')
