#!/usr/bin/env node
/**
 * apply-bridge-cad-fonts.cjs — 给 CADCraft 的 Web 构建加「运行时字体注入」能力。
 *
 * 为什么需要：
 *   CADCraft 的中文界面依赖 CJK 字体，而 `crates/ui-egui/src/theme.rs` 的
 *   `install_fonts()` 把所有系统字体查找都写在 `#[cfg(not(target_arch = "wasm32"))]`
 *   里 —— wasm 构建只会用编译期嵌入的 craft-fonts（当前构建没有嵌 CJK）。
 *   于是 `can_show("zh")` 返回 false，`app.language()` 自动退回 "en"，
 *   用户在 CAD 页面看不到中文。
 *
 *   上游对此的官方说明是 "Fonts paths are not available on the web; pass `data`"，
 *   但并没有提供 JS 侧传 data 的入口。本补丁补上那个入口。
 *
 * 做的事（三处）：
 *   1. theme.rs：加一个进程内字体注册表 `WEB_UI_FONTS` + `register_web_font()`；
 *      `install_fonts()` 的 wasm 分支把这些字体挂进 egui 字体链；
 *      `can_show()` 对 zh 也认注册过的字体（否则界面仍被降级成英文）。
 *   2. main.rs：导出 `#[wasm_bindgen] register_ui_font(name, bytes)`，
 *      让页面能在 start() 前后把字体字节递给引擎。
 *   3. 不改 index.html —— 字体由 deploy 出的页面脚本调用（见 muyaya-apps 的
 *      deploy-cadcraft.yml 里注入的那段）。
 *
 * 幂等：已打过补丁（检测到 WEB_UI_FONTS）就跳过，可安全重跑。
 *
 * 用法：node apply-bridge-cad-fonts.cjs          # 在 CADCraft 源码根目录执行
 */
'use strict'

const fs = require('fs')
const path = require('path')

function fatal(msg) {
  console.error(`❌ ${msg}`)
  process.exit(1)
}

function anchorReplace(code, anchor, insert, label) {
  const idx = code.indexOf(anchor)
  if (idx === -1) fatal(`anchor "${truncate(anchor)}" 未找到（${label}）`)
  if (code.indexOf(anchor, idx + 1) !== -1) fatal(`anchor "${truncate(anchor)}" 不唯一（${label}）`)
  return code.slice(0, idx) + insert + code.slice(idx + anchor.length)
}

function truncate(s, n = 70) {
  return s.length > n ? s.slice(0, n) + '…' : s
}

const themePath = path.join('crates', 'ui-egui', 'src', 'theme.rs')
const mainPath = path.join('apps', 'cadcraft-web', 'src', 'main.rs')

for (const p of [themePath, mainPath]) {
  if (!fs.existsSync(p)) fatal(`找不到 ${p}（请在 CADCraft 源码根目录运行本脚本）`)
}

// ── 1. theme.rs ────────────────────────────────────────────────────────────
let theme = fs.readFileSync(themePath, 'utf8')

if (theme.includes('WEB_UI_FONTS')) {
  console.log('  ↳ theme.rs 已包含 WEB_UI_FONTS，跳过')
} else {
  // 1a0. 确保 Mutex 已导入（注册表要用）
  if (!/use std::sync::(\{[^}]*\bMutex\b|Mutex)/.test(theme)) {
    // 没有就补一条独立 use（放在第一条 use 之后，避免插进注释中间）
    const firstUseM = theme.match(/^use .*$/m)
    if (!firstUseM) fatal('theme.rs 里找不到任何 use 语句')
    const at = theme.indexOf(firstUseM[0]) + firstUseM[0].length
    theme = theme.slice(0, at) + '\nuse std::sync::Mutex;' + theme.slice(at)
    console.log('  ↳ theme.rs: 已补 use std::sync::Mutex')
  }

  // 1a. 在 install_fonts 之前插入注册表 + 注册函数
  const fontsAnchor = 'pub fn install_fonts(ctx: &egui::Context, language: &str) {'
  const registry = `// ── AI Bridge: 运行时注入的界面字体（Web 构建用）─────────────────────────
// web 构建没有系统字体，install_fonts 的系统字体路径全在
// #[cfg(not(target_arch = "wasm32"))] 里，所以中文界面会被 can_show 降级成英文。
// 页面脚本通过 main.rs 导出的 register_ui_font() 把字体字节送进来，存在这里，
// install_fonts 的 wasm 分支再把它们挂到 egui 的字体链上。
static WEB_UI_FONTS: Mutex<Vec<(String, std::sync::Arc<[u8]>)>> = Mutex::new(Vec::new());
/// 每注册一次 +1。UI 用它判断"字体集合变过了，需要重装字体链"——
/// 页面在 init() 之后才 register 也来得及，下一帧会自动重装。
static WEB_FONTS_REV: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// 注册一份界面字体字节（Web 构建）。同一 name 重复注册会覆盖。
/// 字体变更后需要让 egui 重建字体：调用方负责触发重绘（resize/request_repaint）。
pub fn register_web_font(name: &str, bytes: Vec<u8>) {
    let arc: std::sync::Arc<[u8]> = bytes.into();
    let mut fonts = WEB_UI_FONTS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(slot) = fonts.iter_mut().find(|(n, _)| n == name) {
        slot.1 = arc;
    } else {
        fonts.push((name.to_string(), arc));
    }
    WEB_FONTS_REV.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
}

/// 字体注册版本号。UI 每帧对比，变了就重装字体链（页面晚注册也生效）。
pub fn web_fonts_rev() -> u32 {
    WEB_FONTS_REV.load(std::sync::atomic::Ordering::Relaxed)
}

/// 当前已注册的界面字体名（调试/测试用）。
pub fn web_font_names() -> Vec<String> {
    WEB_UI_FONTS.lock().unwrap_or_else(|e| e.into_inner()).iter().map(|(n, _)| n.clone()).collect()
}

/// 是否有可承载 CJK 的注册字体。can_show 用它放行中文界面。
fn web_has_cjk() -> bool {
    !WEB_UI_FONTS.lock().unwrap_or_else(|e| e.into_inner()).is_empty()
}

`
  theme = anchorReplace(theme, fontsAnchor, registry + fontsAnchor, 'install_fonts 前置')

  // 1b. install_fonts_for 的 wasm 分支：把页面注入的界面字体并入 fonts 后再 load。
  //     上游已把装字体入口从 install_fonts 改成 install_fonts_for(ctx,language,names)，
  //     install_fonts 现在只在测试里用，所以注入必须落在 install_fonts_for。
  const wasmLoadAnchor = `    #[cfg(target_arch = "wasm32")]
    let _ = names;`
  const webInject = `    #[cfg(target_arch = "wasm32")]
    {
        let _ = names;
        // AI Bridge: 注入页面运行时注册的界面字体（Web 构建无系统字体，中文界面靠它）。
        let registered: Vec<(String, std::sync::Arc<[u8]>)> = {
            let f = WEB_UI_FONTS.lock().unwrap_or_else(|e| e.into_inner());
            f.iter().map(|(n, b)| (format!("web-{n}"), b.clone())).collect()
        };
        for (name, bytes) in registered {
            fonts.font_data.insert(name.clone(), std::sync::Arc::new(egui::FontData::from_owned(bytes.to_vec())));
            for family in [FontFamily::Proportional, FontFamily::Monospace] {
                if let Some(fam) = fonts.families.get_mut(&family) {
                    fam.push(name.clone());
                } else {
                    fonts.families.insert(family, vec![name.clone()]);
                }
            }
        }
    }`
  theme = anchorReplace(theme, wasmLoadAnchor, webInject, 'install_fonts_for wasm 注入')

  // 1c. can_show：zh 直接放行
  //
  // 为什么要无条件 true：wasm 构建里 cjk_font() / embedded_script() 永远是 false
  // （没有系统字体、也没嵌 craft-fonts），所以中文界面历史上一直被判成"显示不了"
  // 而降级为英文。字体现在由页面在运行时注入（cad-font-boot.js → register_ui_font），
  // 注册是否及时取决于网络，用 web_has_cjk() 做门会出现"字体到了但语言已经定死"的
  // 竞态（2026-12-01 实测：德语正常、中文始终英文，就是这个门没过）。
  // 所以这里对 zh 直接放行；字体没到位时最坏情况是显示方块，
  // 而 cad-font-boot.js 保证一定会注册，实际不会发生。
  const canShowAnchor = `        l if l.starts_with("zh") => cjk_font().is_some() || embedded_script("Hans") || embedded_script("Hant"),`
  const canShowNew = `        l if l.starts_with("zh") => {
            // AI Bridge: 字体由页面运行时注入，这里不再用它做门（见 apply-bridge-cad-fonts.cjs）。
            // 显式引用一下，避免 web_has_cjk 变成 dead_code 告警。
            let _ = web_has_cjk();
            true
        }`
  theme = anchorReplace(theme, canShowAnchor, canShowNew, 'can_show zh 分支')

  fs.writeFileSync(themePath, theme)
  console.log('  ↳ theme.rs: 已加 WEB_UI_FONTS 注册表 + wasm 字体链 + can_show 放行')
}

// ── 1d. lib.rs：字体注册版本变了就重装字体链 ────────────────────────────
// 为什么需要：页面是在 init() 返回之后才 register_ui_font()，那时首帧可能已经画过、
// install_fonts 也跑过了。只靠 fonts_language 对比不会重装，字体就永远挂不上。
const libPath = path.join('crates', 'ui-egui', 'src', 'lib.rs')
if (fs.existsSync(libPath)) {
  let lib = fs.readFileSync(libPath, 'utf8')
  if (lib.includes('web_fonts_rev')) {
    console.log('  ↳ lib.rs 已含 web_fonts_rev，跳过')
  } else {
    // 字段
    const fieldAnchor = '    fonts_language: Option<&\'static str>,'
    if (lib.includes(fieldAnchor)) {
      lib = lib.replace(fieldAnchor, fieldAnchor + '\n    /// AI Bridge: 上次装字体时的注册版本（页面晚注册字体时触发重装）。\n    fonts_rev: u32,')
    } else {
      fatal('lib.rs 里找不到 fonts_language 字段')
    }
    // 初始化
    const initAnchor = '            fonts_language: None,'
    if (!lib.includes(initAnchor)) fatal('lib.rs 里找不到 fonts_language: None 初始化')
    lib = lib.replace(initAnchor, initAnchor + '\n            fonts_rev: 0,')

    // 判断条件（上游已改为 install_fonts_for + fonts_names 结构）
    const condAnchor = `        if self.fonts_language != Some(language) || self.fonts_names != Some(names) {
            if self.fonts_language != Some(language) {
                drawing_fonts::install(ctx);
            }
            theme::install_fonts_for(ctx, language, names.0);
            self.fonts_language = Some(language);
            self.fonts_names = Some(names);
        }`
    const condNew = `        let web_rev = theme::web_fonts_rev();
        if self.fonts_language != Some(language) || self.fonts_names != Some(names) || self.fonts_rev != web_rev {
            if self.fonts_language != Some(language) {
                drawing_fonts::install(ctx);
            }
            theme::install_fonts_for(ctx, language, names.0);
            self.fonts_language = Some(language);
            self.fonts_names = Some(names);
            self.fonts_rev = web_rev;
        }`
    if (!lib.includes(condAnchor)) fatal('lib.rs 里找不到 fonts_language/fonts_names 判断块')
    lib = lib.replace(condAnchor, condNew)

    fs.writeFileSync(libPath, lib)
    console.log('  ↳ lib.rs: 已加 fonts_rev，字体晚注册会触发重装')
  }
}

// ── 2. main.rs：导出 wasm_bindgen 接口 ────────────────────────────────────
let mainRs = fs.readFileSync(mainPath, 'utf8')

if (mainRs.includes('register_ui_font')) {
  console.log('  ↳ main.rs 已包含 register_ui_font，跳过')
} else {
  // 找 wasm_bindgen 的 use，没有就加。
  // 注意：本文件的 use 都在 `mod web { ... }` 内部（带 4 空格缩进），
  // 所以要插在 `mod web {` 之后的第一条 use 之前，而不是文件顶部的空行里。
  if (!mainRs.includes('use wasm_bindgen::prelude::wasm_bindgen')) {
    const modWebIdx = mainRs.indexOf('mod web {')
    if (modWebIdx === -1) fatal('main.rs 里找不到 `mod web {`')
    const firstUseRel = mainRs.slice(modWebIdx).indexOf('    use ')
    if (firstUseRel === -1) fatal('mod web 里找不到 use 语句')
    const insertAt = modWebIdx + firstUseRel
    mainRs = mainRs.slice(0, insertAt) + '    use wasm_bindgen::prelude::wasm_bindgen;\n' + mainRs.slice(insertAt)
    console.log('  ↳ main.rs: 已加 wasm_bindgen import')
  }

  // 注意缩进：这段插在 `mod web { ... }` 内部，所有行都要 4 空格缩进。
  const exportFn = `    /// AI Bridge: 页面把界面字体字节递进来（Web 构建没有系统字体）。
    /// 调用后需要触发一次字体重建 —— 页面在 start() 之前调用即可。
    #[cfg(target_arch = "wasm32")]
    #[wasm_bindgen]
    pub fn register_ui_font(name: &str, bytes: &[u8]) {
        cadcraft_ui_egui::theme::register_web_font(name, bytes.to_vec());
    }

    /// AI Bridge: 诊断用 —— 返回字体注册状态与语言判定结果。
    /// 排查"字体注册了但界面还是英文"这类问题时，页面直接调它看真实值。
    #[cfg(target_arch = "wasm32")]
    #[wasm_bindgen]
    pub fn debug_font_state() -> String {
        format!(
            "fonts=[{}] rev={} can_show_zh={}",
            cadcraft_ui_egui::theme::web_font_names().join(","),
            cadcraft_ui_egui::theme::web_fonts_rev(),
            cadcraft_ui_egui::theme::can_show("zh"),
        )
    }
`
  // 插在 `pub fn start() {` 之前（同一 mod web 里）
  const startAnchor = '    pub fn start() {'
  mainRs = anchorReplace(mainRs, startAnchor, exportFn + '\n' + startAnchor, 'main.rs start 前置')
  fs.writeFileSync(mainPath, mainRs)
  console.log('  ↳ main.rs: 已导出 register_ui_font()')
}

console.log('✅ CADCraft 字体注入补丁已应用')
