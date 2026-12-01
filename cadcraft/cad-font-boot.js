/*
 * cad-font-boot.js — 页面侧：给 CADCraft 启用中文界面。
 *
 * 前置：apply-bridge-cad-fonts.cjs 已给 wasm 加了 register_ui_font() 导出
 * （见 muyaya-apps 的 deploy-cadcraft.yml）。
 *
 * 做的事：
 *   1. fetch 一份 CJK 字体（默认 ../lightcraft/lightcraft_zh_hans.otf，
 *      族名 Noto Sans CJK SC，正好命中 CADCraft 的 notosanscjk 候选）。
 *   2. 等 window.wasmBindings 就绪后调 register_ui_font('cjk', bytes)。
 *      Rust 侧收到后会让下一帧重装字体链（fonts_rev 机制），不用赶在首帧前。
 *   3. 把 interfaceLanguage 设为 zh 写进 localStorage['cadcraft.prefs']，
 *      下次启动 CADCraft 的 load_prefs() 会读它。
 *      已经显式选过语言的用户（值不是 auto/缺省）不动。
 *
 * 注入方式：CADCraft 的 index.html 里 <script src="cad-font-boot.js"></script>
 *   （deploy-cadcraft.yml 负责放进去）。
 *
 * 全部失败都静默降级为英文界面，不影响 CADCraft 本身可用。
 */
(function () {
  'use strict'

  var FONT_URL = window.__CADCRAFT_FONT_URL__ || '../lightcraft/lightcraft_zh_hans.otf'
  var PREFS_KEY = 'cadcraft.prefs'
  var MARKER = 'cadcraft.fontBootDone'

  // ── 1. 预设界面语言（在 wasm 读 prefs 之前写，最省事）──
  try {
    var raw = localStorage.getItem(PREFS_KEY)
    var prefs = raw ? JSON.parse(raw) : {}
    var cur = prefs && prefs.interfaceLanguage
    // 只在用户没显式选过（undefined/auto）时设成 zh，尊重后续手改。
    if (!cur || cur === 'auto') {
      prefs.interfaceLanguage = 'zh'
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
    }
  } catch (e) { /* localStorage 不可用，忽略 */ }

  // ── 2. 注册字体 ──
  // wasmBindings 要等 Trunk 的 init() 完成；register_ui_font 是新增导出，
  // 老版本 wasm 没有它，做存在性检查。
  function registerOnce() {
    var b = window.wasmBindings
    if (!b || typeof b.register_ui_font !== 'function') return false
    if (window[MARKER]) return true
    window[MARKER] = true
    fetch(FONT_URL)
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status)
        return r.arrayBuffer()
      })
      .then(function (buf) {
        b.register_ui_font('cjk', new Uint8Array(buf))
        console.log('[i18n] CADCraft 中文字体已注册，界面将切到简体中文')
      })
      .catch(function (e) {
        console.warn('[i18n] CADCraft 字体加载失败，界面保持英文：', e && e.message ? e.message : e)
      })
    return true
  }

  if (registerOnce()) return
  window.addEventListener('TrunkApplicationStarted', function () { registerOnce() })
  // 兜底：事件可能已经派发过，或某些版本不派发
  var tries = 0
  var timer = setInterval(function () {
    if (registerOnce() || ++tries > 40) clearInterval(timer)
  }, 250)
})()
