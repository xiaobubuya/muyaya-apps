/**
 * AI Chat Widget — 悬浮聊天组件 (Plan B: Browser Execution)
 * 嵌入 Studio / PhotoCraft / LightCraft 编辑器页面
 *
 * Plan B 核心思想：AI 只负责解析指令生成调整参数，
 * 浏览器端直接通过 window.Studio.setValue() 执行，
 * 不需要上传图片到服务器，不需要 CLI 处理。
 *
 * Usage: <script src="/ai-widget.js"></script>
 */
(function() {
  'use strict';

  // 后端地址：Cloudflare 命名隧道，永久稳定。
  // 2026-10-26 之前这里是匿名 trycloudflare 地址，每次 cloudflared 重启就换域名，
  // 而代码里写死一个 —— 一旦那个进程重启，悬浮球就永远显示「已断开」。
  // 现在由服务器上的 cloudflared.service（muyaya-ai 隧道）提供：
  //   ai.muyaya.world → http://localhost:3000
  // HTTPS + WSS 都能用，绕开 GitHub Pages 的 mixed content 限制。
  // 站内优先：相册站点（nginx 的 /ai/）已经把本机 AI 服务代理出来了，
  // 同源、不需要域名解析 —— 备案期 ai.muyaya.world 的 DNS 是关的，走隧道必然「已断开」。
  // 独立部署（GitHub Pages 那种，同源没有 /ai/）探测失败时，自动退回隧道。
  const STATION_BASE = '/ai';
  const TUNNEL_URL = 'https://ai.muyaya.world';

  let API_BASE = TUNNEL_URL;
  // 工作区 token：agent 在 loop 里用它经 WS 定向拉取本浏览器实时状态（observe→act）。
  const WIDGET_TOKEN = 'wt_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  // 会话 id：同一页面内多轮复用同一 dsh 会话 → 保留对话记忆、由 dsh 自行 compact（不设轮次上限）。
  const CHAT_SESSION = 'cs_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  let WS_URL = TUNNEL_URL.replace('https:', 'wss:') + '/ws?key=bubu&t=' + WIDGET_TOKEN;
  const API_KEY = 'bubu';

  /** 探一下站内代理在不在；有就用同源 /ai（含 ws），没有就用隧道。 */
  const baseReady = (function () {
    const override = (typeof window !== 'undefined' && window.MUYAYA_AI_BASE) || null;
    if (override) {
      API_BASE = override;
      WS_URL = override.replace(/^http/, 'ws') + '/ws?key=bubu&t=' + WIDGET_TOKEN;
      return Promise.resolve(API_BASE);
    }
    if (typeof fetch !== 'function' || !/^https?:$/.test(location.protocol)) return Promise.resolve(API_BASE);
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctl ? setTimeout(function () { ctl.abort(); }, 900) : null;
    return fetch(STATION_BASE + '/api/health', { signal: ctl ? ctl.signal : undefined })
      .then(function (r) {
        if (timer) clearTimeout(timer);
        if (!r.ok) return API_BASE;
        API_BASE = STATION_BASE;
        WS_URL = (location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + STATION_BASE + '/ws?key=bubu&t=' + WIDGET_TOKEN;
        return API_BASE;
      })
      .catch(function () { if (timer) clearTimeout(timer); return API_BASE; });
  })();

  // ── State ──
  let ws = null;
  let currentTaskId = null;
  let isProcessing = false;
  let currentAbort = null; // 进行中的解析请求的中止控制器（长 agent 循环可手动停）
  let currentTool = 'photocraft';
  let panelOpen = false;
  // 思考档位：低/中/高。默认高（准确优先），记住用户上次选择。随请求发 payload.reasoning。
  let currentReasoning = (function () { try { var v = localStorage.getItem('ai-reasoning'); return (v === 'low' || v === 'medium' || v === 'high') ? v : 'high'; } catch (e) { return 'high'; } })();
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let wsPingTimer = null;      // WS 心跳：每 30s 发 ping，服务端回 pong，防 nginx proxy_read_timeout 掐断空闲连接
  let editorGreeted = false;   // "已连接 XX 编辑器"只提示一次，避免反复开关面板刷屏
  let editorType = null; // 'studio' | 'photocraft' | 'lightcraft' | null
  let activeCommands = []; // Currently active adjustment commands
  const MAX_RECONNECT = 10;

  // ── Editor Integration ──
  function detectEditor() {
    if (window.Studio && window.Studio.setValue) {
      editorType = 'studio';
      currentTool = 'photocraft';
      return 'Studio 修图';
    }
    if (window.photocraft && window.photocraft.hasImage) {
      editorType = 'photocraft';
      currentTool = 'photocraft';
      return 'PhotoCraft';
    }
    // LightCraft 只挂了 { command }，没有 hasImage —— 以前这里是永远为假的判断，
    // 所以 LightCraft 页面永远"未检测到编辑器"。有 command 就当是它。
    if (window.lightcraft && typeof window.lightcraft.command === 'function') {
      editorType = 'lightcraft';
      currentTool = 'lightcraft';
      return 'LightCraft';
    }
    // CADCraft：canvas id 是 cadcraft_canvas，桥把 execute_command 挂到
    // window.wasmBindings 再由 cad-shim.js 抄到 window。它和 PhotoCraft 一样有
    // execute_command，但命令域是 2D CAD 绘图。不单独识别的话会落到默认值
    // 'photocraft'，后端就按修图去解析，于是 CAD 页面里说"不具备绘图能力"。
    if (document.getElementById('cadcraft_canvas')
        || (window.wasmBindings && typeof window.wasmBindings.execute_command === 'function')) {
      editorType = 'cadcraft';
      currentTool = 'cadcraft';
      return 'CADCraft';
    }
    return null;
  }

  /**
   * Check if PhotoCraft AI Bridge is available (new API after Rust patch).
   * When available, window.execute_command() can drive the full PhotoCraft engine.
   */
  function hasPhotoCraftAIBridge() {
    return typeof window.execute_command === 'function' && typeof window.has_session === 'function';
  }


  /**
   * Execute commands in PhotoCraft via AI Bridge (preferred after Rust patch).
   */
  /** 上一次提交给 PhotoCraft 的结果（预设与滑块用它判断成败）。 */
  let lastPCApply = { applied: 0, rejected: [] };

  /**
   * Execute commands in PhotoCraft via AI Bridge (preferred after Rust patch).
   * opts.strict 是一组允许的 id：预设和滑块用的是写死的命令，写错要当场暴露，
   * 不能像旧映射表那样静默失败还提示"已应用"。
   */
  /**
   * 读当前文档状态 → 结构化快照（只读，不改任何东西）。
   *
   * 为什么需要：AI 不能靠"记住我改过什么"来理解文档。用户按一次 Ctrl+Z、
   * 手动拖滑块、新建蒙版，那份记忆立刻失真，而且 AI 自己不知道。
   * 正确做法是每轮对话前读"现在是什么"——文档本身才是唯一事实来源。
   *
   * 依赖 wasm 侧的 waker 修复（execute_command 现在会真的 resolve 并带回结果）。
   * 老 wasm 上会超时，此时返回 null，调用方按"无状态"处理，不影响原有流程。
   */
  async function inspectDocumentState() {
    if (!hasPhotoCraftAIBridge() || !window.has_session()) return null;

    // 首选：同步读引擎每帧推上来的快照（inspect_state 导出）。
    // 这条路径不排队、不 await、不碰 waker —— wasm 上最可靠。
    try {
      if (typeof window.inspect_state === 'function') {
        const raw = window.inspect_state();
        if (raw && typeof raw === 'string' && raw.length > 2) {
          const parsed = JSON.parse(raw);
          return normalizeState(parsed);
        }
      }
    } catch (e) {
      console.warn('[AI Widget] inspect_state 读取失败:', e && e.message);
    }

    // 兜底：老 wasm 没有 inspect_state，退回异步命令（可能拿不到结果）
    return await inspectViaCommands();
  }

  /** 把引擎快照规整成前端统一格式 */
  function normalizeState(parsed) {
    try {
      const out = {};
      const L = parsed.layers;
      if (L) {
        const arr = Array.isArray(L) ? L : (L.layers || []);
        out.layerCount = arr.length;
        out.activeLayer = L && L.activeLayer !== undefined ? L.activeLayer : null;
        out.layers = arr.slice(0, 40).map(function (x) {
          const o = { name: x.name, kind: x.kind };
          if (x.visible === false) o.hidden = true;
          if (x.hasMask || x.mask) o.hasMask = true;
          if (x.selected) o.selected = true;
          if (x.active) o.active = true;
          if (x.parent) o.parent = x.parent;
          return o;
        });
        if (arr.length > 40) out.layersTruncated = arr.length - 40;
      }
      if (parsed.document) out.document = parsed.document;
      out.hasSelection = !!parsed.selection;
      if (parsed.selection) {
        const n = parsed.selection.subpaths;
        if (typeof n === 'number') out.selectionSubpaths = n;
      }
      // 一个都没有说明文档还没开
      if (out.layerCount === undefined && !out.document) return null;
      return out;
    } catch (e) {
      return null;
    }
  }

  /** 兜底路径：用 execute_command 逐条读（老 wasm 或 inspect_state 不可用时） */
  async function inspectViaCommands() {
    const LIMIT = 4000;
    async function readCmd(command, params) {
      try {
        const raw = await Promise.race([
          window.execute_command(command, JSON.stringify(params || {})),
          new Promise(function (_, rej) { setTimeout(function () { rej(new Error('__timeout__')); }, LIMIT); }),
        ]);
        let v = raw;
        if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { /* 非 JSON 原样 */ } }
        return { ok: true, data: v };
      } catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
      }
    }

    try {
      const [docR, layersR, selR] = await Promise.all([
        readCmd('document.inspect', {}),
        readCmd('layer.list', { flat: true }),
        readCmd('select.toWorkPath', { tolerance: 2 }),
      ]);
      if (!docR.ok && !layersR.ok) return null;
      return normalizeState({
        document: docR.ok ? docR.data : null,
        layers: layersR.ok ? layersR.data : null,
        selection: selR.ok ? selR.data : null,
      });
    } catch (e) {
      return null;
    }
  }

  /** 把状态快照压成一行人话，塞进 payload 给后端拼 prompt */
  function describeState(snap) {
    if (!snap) return null;
    const parts = [];
    if (snap.document && typeof snap.document === 'object') {
      const d = snap.document;
      const w = d.width || d.w, h = d.height || d.h;
      if (w && h) parts.push('画布 ' + w + '×' + h);
      if (d.mode) parts.push('模式 ' + d.mode);
    }
    if (typeof snap.layerCount === 'number') {
      let s = snap.layerCount + ' 个图层';
      const masked = (snap.layers || []).filter(function (L) { return L.hasMask; }).length;
      if (masked) s += '（' + masked + ' 个带蒙版）';
      parts.push(s);
    }
    if (snap.hasSelection) {
      parts.push('当前有选区' + (snap.selectionSubpaths ? '（' + snap.selectionSubpaths + ' 条子路径）' : ''));
    } else {
      parts.push('当前无选区');
    }
    return parts.length ? parts.join('，') : null;
  }

  async function executePhotoCraftCommands(commands, opts) {
    if (!hasPhotoCraftAIBridge() || !window.has_session()) return false;
    const strict = opts && opts.strict ? opts.strict : null;

    // The bridge queues a command and waits for the eframe loop to drain it.
    // Its promise never settles (no waker), so fire it and force one repaint:
    // without the repaint an idle editor never runs the frame that applies it.
    function submit(commandId, params) {
      const pending = window.execute_command(commandId, JSON.stringify(params));
      if (pending && typeof pending.catch === 'function') {
        pending.catch(function(e) { console.warn('[AI Widget] bridge rejected:', e && e.message); });
      }
      if (typeof window.request_repaint === 'function') window.request_repaint();
    }

    let applied = 0;
    const rejected = [];
    for (const cmd of commands) {
      try {
        // Native PhotoCraft command from /api/parse: { id, params }.
        if (cmd && typeof cmd.id === 'string' && cmd.id) {
          if (strict && !strict.has(cmd.id)) { rejected.push(cmd.id); continue; }
          const params = cmd.params && typeof cmd.params === 'object' ? cmd.params : {};
          submit(cmd.id, params);
          applied++;
          photocraftUndo.__steps = (photocraftUndo.__steps || 0) + 1;   // 一步 = 一条命令（撤销时按这个数撤）
          continue;
        }
        // 旧 Studio 形状 {key, value}：后端早已只吐原生命令，这里不再猜映射，
        // 直接报出来（旧映射表指向的 adjust.* 引擎里一条都不存在）。
        if (cmd && cmd.key) {
          rejected.push('旧格式:' + cmd.key);
          continue;
        }
      } catch (e) {
        console.warn('[AI Widget] PhotoCraft command failed:', cmd && (cmd.id || cmd.key), ':', e.message);
        rejected.push(cmd && (cmd.id || cmd.key));
      }
    }
    lastPCApply = { applied: applied, rejected: rejected };
    return applied > 0;
  }

  /**
   * Execute adjustment commands in the editor.
   * Tries PhotoCraft AI Bridge first, then Studio (legacy), then Canvas 2D fallback.
   */
  /* ────────────────────────────────────────────────────────────────
   * LightCraft 执行器
   *
   * LightCraft 是另一套引擎：只有 `lightcraft.command(id, JSON字符串)`，
   * 而且"调什么"叫 develop 控件（`develop.controls` 里有 id/范围/当前值），
   * 一套控件改一次：`develop.set {"values":{"light.exposure":1.2}}`（绝对值）。
   *
   * AI 后端（/api/parse）不管 tool 传什么，吐的都是 **PhotoCraft 的命令 id**
   * （image.adjustments.* / filter.*），所以这里把这些指令翻译成 LightCraft 的控件值：
   *   - 参数按"相对调整"理解（用户说"亮一点"就是加一点，说两次就更亮）；
   *   - 先读当前值，加完按控件的 min/max 夹住，再一次性 develop.set。
   */

  // PhotoCraft 命令 id → LightCraft 控件的增量。函数返回 {控件id: 增量}。
  const PC_TO_LC = {
    // 亮度是 EV（LightCraft -5..5），PhotoCraft 亮度是 -150..150 的"档"：除以 100 再乘 1.5 手感接近
    'image.adjustments.brightnessContrast': (p) => ({
      'light.exposure': num(p.brightness) / 100 * 1.5,
      'light.contrast': num(p.contrast),
    }),
    'image.adjustments.exposure': (p) => ({
      'light.exposure': num(p.exposure) || num(p.value) / 100 * 5,
    }),
    'image.adjustments.vibrance': (p) => ({
      'color.vibrance': num(p.vibrance),
      'color.saturation': num(p.saturation),
    }),
    'image.adjustments.hueSaturation': (p) => ({
      'grading.global.hue': p.hue == null ? 0 : (num(p.hue) + 360) % 360,   // 色相是 0..360 的环
      'color.saturation': num(p.saturation),
      'grading.global.lum': num(p.lightness),
    }),
    // 黑白不再是"降饱和近似"：LightCraft 有自己的 treatment（color | bw），
    // 切过去以后 bwMix 的 8 个通道才生效 —— 这才是真黑白。
    'image.adjustments.desaturate': () => ({ __treatment: 'bw' }),
    'image.adjustments.blackWhite': (p) => {
      const out = { __treatment: 'bw' };
      // 通道混合：PhotoCraft 传 reds/yellows/... 是 -200..300，LightCraft 的 bw.* 是 -100..100
      const BW = { reds: 'bw.red', yellows: 'bw.yellow', greens: 'bw.green', cyans: 'bw.aqua',
                   blues: 'bw.blue', magentas: 'bw.magenta', oranges: 'bw.orange' };
      for (const k in BW) if (p[k] != null) out[BW[k]] = { abs: num(p[k]) };
      return out;
    },
    'image.adjustments.shadowsHighlights': (p) => ({
      'light.shadows': num(p.shadowAmount) * (p.shadows == null ? 1 : num(p.shadows) / 50),
      'light.highlights': -num(p.highlightAmount) * (p.highlights == null ? 1 : num(p.highlights) / 50),
    }),
    // 色彩平衡：[青-红, 洋红-绿, 黄-蓝] 三个通道。用红/蓝的差值推断"更暖还是更冷"，
    // 绿的多寡推断洋红/绿偏移 —— LightCraft 侧没有逐带调整，落到色温/色调最稳。
    'image.adjustments.colorBalance': (p) => {
      const band = (a) => (Array.isArray(a) ? a : [0, 0, 0]);
      const sums = [0, 1, 2].map(i =>
        (num(band(p.shadows)[i]) + num(band(p.midtones)[i]) + num(band(p.highlights)[i])) / 3);
      const [r, g, b] = sums;
      if (!r && !g && !b) return null;
      return { 'wb.temp': 600 * (r - b) / 100, 'wb.tint': 20 * g / 100 };
    },
    'image.adjustments.photoFilter': (p) => {
      const t = PHOTO_FILTER_EV[p.filter];
      if (!t) return null;
      return { 'wb.temp': t.temp, 'wb.tint': t.tint || 0, 'color.saturation': t.sat || 0 };
    },
    'filter.sharpen.unsharpMask': (p) => {
      const out = { 'detail.sharpenAmount': num(p.amount) || num(p.strength) };
      // 半径和阈值是"设成多少"，不是"再加多少"（AI 给的是绝对值）
      if (p.radius != null) out['detail.sharpenRadius'] = { abs: num(p.radius) };
      if (p.threshold != null) out['detail.sharpenMasking'] = { abs: num(p.threshold) };
      return out;
    },
    'filter.sharpen.smartSharpen': (p) => ({ 'detail.sharpenAmount': num(p.amount) || 60 }),
    'filter.sharpen.sharpen': (p) => ({ 'detail.sharpenAmount': num(p.amount) || 40 }),
    'filter.sharpen.sharpenMore': (p) => ({ 'detail.sharpenAmount': num(p.amount) || 70 }),
    'filter.sharpen.sharpenEdges': (p) => ({ 'detail.sharpenAmount': num(p.amount) || 50 }),
    'filter.noise.reduceNoise': (p) => ({
      'detail.nrLuminance': num(p.strength) || num(p.amount) || 40,
      'detail.nrColor': num(p.colorNoise) || 0,
    }),
    'filter.noise.median': (p) => ({ 'detail.nrLuminance': num(p.radius) * 8 }),
    'filter.noise.despeckle': (p) => ({ 'detail.nrLuminance': num(p.strength) || 30 }),
    'filter.gallery.grain': (p) => ({
      'grain.amount': num(p.amount) || num(p.intensity) || 30,
      'grain.size': num(p.size) || 0,
    }),
    'filter.gallery.filmGrain': (p) => ({ 'grain.amount': num(p.amount) || 25 }),
    'image.adjustments.invert': null,
    'image.crop': null,
  };

  // 常用暖/冷滤镜 → 色温/色调的偏移（LightCraft 色温是开尔文，6500 为中性）
  const PHOTO_FILTER_EV = {
    warming85: { temp: 900, tint: 6 },
    warming81: { temp: 500, tint: 3 },
    warmingLBA: { temp: 1100, tint: 10 },
    cooling80: { temp: -900, tint: -6 },
    coolingLBB: { temp: -1200, tint: -10 },
    sepia: { temp: 600, tint: 8, sat: -35 },
    deepRed: { temp: 800, tint: 18 },
    underWater: { temp: -1200, tint: -14 },
  };

  function num(v) {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return isFinite(n) ? n : 0;
  }

  const hasLightCraft = () => !!(window.lightcraft && typeof window.lightcraft.command === 'function');
  const lightcraftUndo = Object.create(null);   // 控件id → 改动前的值
  const photocraftUndo = Object.create(null);   // __steps：本次对话往 PhotoCraft 历史里写了几步
  let lightcraftUnsupported = [];               // 上次没能表达的指令 id

  /** 读当前 treatment（'color' | 'bw'） */
  async function lightcraftTreatment() {
    try {
      const g = JSON.parse(await window.lightcraft.command('develop.get', '{}'));
      return g && g.treatment ? String(g.treatment) : null;
    } catch (e) {
      return null;
    }
  }

  /** 撤销：LightCraft 的 develop.reset 清掉所有调整（含 treatment），实测像素级回原始；
   *  万一 reset 失败，退回"把动过的控件按记录值写回去"。 */
  /** 合成一次 Ctrl+Z（引擎认未受信任的 keydown，实测与真人按键同一条代码路径）。 */
  async function lightcraftSynthUndo() {
    const canvas = document.querySelector('canvas');
    if (canvas) {
      // 引擎只处理 canvas 有焦点时的按键；canvas 默认没有 tabindex，focus() 落不下去
      if (!canvas.hasAttribute('tabindex')) canvas.setAttribute('tabindex', '0');
      try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) {}
      try { canvas.focus(); } catch (e) {}
      await new Promise(r => setTimeout(r, 320));   // 焦点让出去、等引擎跑一帧再发键，否则第一下会被输入框吞掉
    }
    if (window.__AI_WIDGET_DEBUG) {
      console.log('[AI Widget][debug] 合成 Ctrl+Z，焦点=', document.activeElement && (document.activeElement.id || document.activeElement.tagName));
    }
    for (const t of [canvas, window, document].filter(Boolean)) {
      t.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'z', code: 'KeyZ', keyCode: 90, which: 90,
        ctrlKey: true, bubbles: true, cancelable: true,
      }));
    }
  }

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  /**
   * LightCraft 撤销：按本次对话写进去的步数按 Ctrl+Z（跟用户按键同一条路径）。
   * 只撤这几步，不动用户更早的手动调整。
   */
  async function undoLightCraft() {
    if (!hasLightCraft()) return false;
    const steps = Math.max(1, lightcraftUndo.__steps || 1);
    const readHist = async () => {
      try { return JSON.parse(await window.lightcraft.command('history.list', '{}')); } catch (e) { return null; }
    };
    const press = async () => {
      await lightcraftSynthUndo();
      await sleep(600);
      return readHist();
    };

    let h = await readHist();
    const before = h ? (h.history || []).length : null;
    if (h && before === 0 && (h.cursor === null || h.cursor === undefined)) {
      for (const k in lightcraftUndo) delete lightcraftUndo[k];
      return false;                        // 引擎本来就没记录
    }
    for (let i = 0; i < steps; i++) {
      const prevLen = h ? (h.history || []).length : null;
      h = await press();
      if (h && !(h.history || []).length && (h.cursor === null || h.cursor === undefined)) break;   // 已撤到空
      // 这一下没生效（或读不到历史）就再补一次，宁可多按一下也不误判成"撤不动"
      if (!h || (prevLen !== null && (h.history || []).length === prevLen)) h = await press();
    }
    const after = h ? (h.history || []).length : null;
    // 只有确认一步都没撤掉时才退回引擎 Reset（Reset 会连用户更早的调整一起清掉，属最后手段）
    if (before !== null && after !== null && before > 0 && after >= before) {
      console.warn('[AI Widget] Ctrl+Z 没撤动，退回 develop.reset');
      try { await window.lightcraft.command('develop.reset', '{}'); } catch (e) { return false; }
    }
    for (const k in lightcraftUndo) delete lightcraftUndo[k];
    return true;
  }

  /**
   * PhotoCraft 的撤销：调它自己的 edit.undo（跟用户 Ctrl+Z 是同一个动作），
   * 按本次对话写进去的步数撤，不多撤用户更早的手动调整。
   */
  /** 撤回本组件写进 PhotoCraft 的 n 步（不动用户更早的手动调整）。 */
  async function undoPhotoCraftSteps(n, gap) {
    if (!hasPhotoCraftAIBridge() || !n) return true;
    const wait = gap || 350;
    for (let i = 0; i < n; i++) {
      // 这个 bridge 的 promise 永不 settle（没有 waker），只能发出去再强制重绘一帧
      const pending = window.execute_command('edit.undo', '{}');
      if (pending && typeof pending.catch === 'function') {
        pending.catch(function (e) { console.warn('[AI Widget] edit.undo rejected:', e && e.message); });
      }
      if (typeof window.request_repaint === 'function') window.request_repaint();
      await sleep(wait);
    }
    return true;
  }

  /**
   * PhotoCraft 的撤销：调它自己的 edit.undo（跟用户 Ctrl+Z 是同一个动作），
   * 按本次对话写进去的步数撤，不多撤用户更早的手动调整。
   */
  async function undoPhotoCraft() {
    if (!hasPhotoCraftAIBridge()) return false;
    const steps = Math.max(1, photocraftUndo.__steps || 1);
    const ok = await undoPhotoCraftSteps(steps);
    if (ok) for (const k in photocraftUndo) delete photocraftUndo[k];
    return ok;
  }

  /** 读一遍 develop 控件（id → {value,min,max}），失败返回空表 */
  async function lightcraftControls() {
    const out = Object.create(null);
    try {
      const txt = await window.lightcraft.command('develop.controls', '{}');
      const arr = JSON.parse(txt);
      for (const c of arr) out[c.id] = { value: num(c.value), min: num(c.min), max: num(c.max) };
    } catch (e) {
      console.warn('[AI Widget] 读不到 LightCraft 控件:', e && e.message);
    }
    return out;
  }

  /** 有没有打开的照片（library.info 有 photos 且有渲染中的） */
  async function lightcraftHasImage() {
    try {
      const txt = await window.lightcraft.command('library.info', '{}');
      const info = JSON.parse(txt);
      return num(info.photos) > 0;
    } catch (e) {
      return false;
    }
  }

  async function executeLightCraftCommands(commands) {
    if (!hasLightCraft()) return false;
    const controls = await lightcraftControls();
    const controlCount = Object.keys(controls).length;
    if (!controlCount) {
      console.warn('[AI Widget] LightCraft 没读到控件表（先打开一张照片试试）');
      return false;
    }
    const delta = Object.create(null);
    const absolute = Object.create(null);
    lightcraftUnsupported = [];
    let wantTreatment = null;
    let mapped = 0;

    let wantReset = false;
    for (const cmd of commands) {
      if (!cmd || typeof cmd.id !== 'string') continue;

      // 后端对 LightCraft 已经直接吐 develop.* 指令（见 parse.ts 的 lightcraft 分支），
      // 这三条直接执行，不用再翻译。
      if (cmd.id === 'develop.adjust') {
        const v = (cmd.params && cmd.params.values) || {};
        let hit = 0;
        for (const k in v) { if (controls[k]) { delta[k] = (delta[k] || 0) + num(v[k]); hit++; } }
        if (hit) mapped++; else lightcraftUnsupported.push(cmd.id);
        continue;
      }
      if (cmd.id === 'develop.treatment') { wantTreatment = 'bw'; mapped++; continue; }
      if (cmd.id === 'develop.reset') { wantReset = true; mapped++; continue; }

      const fn = PC_TO_LC[cmd.id];
      if (!fn) {
        console.warn('[AI Widget] LightCraft 暂不支持这条命令:', cmd.id);
        lightcraftUnsupported.push(cmd.id);
        continue;
      }
      const part = fn(cmd.params || {});
      if (!part) continue;
      for (const k in part) {
        if (k === '__treatment') { wantTreatment = part[k]; continue; }
        if (!controls[k]) continue;
        const spec = part[k];
        if (spec && typeof spec === 'object') {
          if (typeof spec.abs === 'number') absolute[k] = spec.abs;
        } else {
          delta[k] = (delta[k] || 0) + num(spec);
        }
      }
      mapped++;
    }
    if (!mapped) return false;

    const values = Object.create(null);
    for (const k in delta) {
      const c = controls[k];
      let v = k in absolute ? absolute[k] : c.value + delta[k];
      if (k === 'grading.global.hue') v = ((v % 360) + 360) % 360;
      const lo = isFinite(c.min) ? c.min : -100, hi = isFinite(c.max) ? c.max : 100;
      values[k] = Math.min(hi, Math.max(lo, Math.round(v * 100) / 100));
    }
    if (wantReset) {
      try {
        await window.lightcraft.command('develop.reset', '{}');
        for (const k in lightcraftUndo) delete lightcraftUndo[k];
        console.log('[AI Widget] LightCraft 已重置');
        return true;
      } catch (e) {
        console.warn('[AI Widget] develop.reset 失败:', e && e.message);
        return false;
      }
    }
    if (!Object.keys(values).length && !wantTreatment) return false;

    try {
      if (wantTreatment) {
        const cur = await lightcraftTreatment();
        if (cur && cur !== wantTreatment) {
          // develop.treatment 是开关不是赋值：先读 develop.get 再决定拨不拨
          if (!('__treatment' in lightcraftUndo)) lightcraftUndo.__treatment = cur;
          await window.lightcraft.command('develop.treatment', '{}');
        }
      }
      if (Object.keys(values).length) {
        const lcSteps = async () => {
          try { const h = JSON.parse(await window.lightcraft.command('history.list', '{}')); return (h.history || []).length; }
          catch (e) { return null; }
        };
        const h0 = await lcSteps();
        await window.lightcraft.command('develop.set', JSON.stringify({ values }));
        const h1 = await lcSteps();
        // 撤销时按真实历史增量按 Ctrl+Z（treatment 开关也可能各算一步，所以读差值而不是固定 +1）
        const added = (h0 === null || h1 === null) ? 1 : Math.max(1, h1 - h0);
        lightcraftUndo.__steps = (lightcraftUndo.__steps || 0) + added;
        // 记下改前的值（Ctrl+Z 撤不动时兜底，用不上也无害）
        for (const k in values) {
          if (!(k in lightcraftUndo)) lightcraftUndo[k] = controls[k] ? controls[k].value : 0;
        }
      }
      console.log('[AI Widget] LightCraft 已应用:', JSON.stringify(values), wantTreatment ? '| treatment=' + wantTreatment : '');
      return true;
    } catch (e) {
      console.warn('[AI Widget] LightCraft develop.set 失败:', e && e.message);
      return false;
    }
  }

  async function executeEditorCommands(commands) {
    // 0. LightCraft：走它自己的 develop.set
    if (editorType === 'lightcraft' && hasLightCraft()) {
      return await executeLightCraftCommands(commands);
    }

    // 1. Try PhotoCraft AI Bridge (new API)
    if (editorType === 'photocraft' && hasPhotoCraftAIBridge()) {
      return await executePhotoCraftCommands(commands);
    }

    // 2. Try Studio (legacy, will be removed)
    if (window.Studio && window.Studio.setValue) {
      return executeStudioCommands(commands);
    }

    // 3. Fallback: Canvas 2D
    return executeCanvasCommands(commands);
  }

  /**
   * Execute adjustment commands directly in the Studio editor.
   * This is the Plan B core: commands run in-browser, no server processing.
   */
  function executeStudioCommands(commands) {
    if (!window.Studio || !window.Studio.setValue) return false;

    let applied = 0;
    for (const cmd of commands) {
      if (!cmd.key || typeof cmd.value !== 'number') continue;
      try {
        window.Studio.setValue(cmd.key, cmd.value);
        applied++;
      } catch (e) {
        console.warn('[AI Widget] Failed to apply', cmd.key, ':', e.message);
      }
    }
    return applied > 0;
  }

  /**
   * 取当前工作区画布，缩到长边 maxEdge 后转 data URL。
   * 供 /api/parse 做视觉分析（定位类需求）；画布被跨域污染时返回 null。
   *
   * 2026-11-13：编码从 PNG 换成 JPEG，并按体积预算自动降档。
   * 原因：长边 1024 的照片 PNG 编出来通常 1.5~3MB，base64 后 2~4MB。
   * 这份 data URL 要走两段慢链路 —— 先上行传到本机后端（几 MB 上传几十秒），
   * 后端再把整份塞给视觉模型。改 JPEG 后同样内容约 150~300KB，两头都快一个数量级。
   * 照片没有透明需求，JPEG 对「看清主体 / 位置」完全够。
   *
   * 预算 700KB 是 base64 字符数（≈520KB 原始字节）：超了就把边长缩 25% 并降质量，
   * 最多试 4 档，保证全景 / 超宽截图这类极端图也不会退回几 MB。
   * 先铺白底：JPEG 不支持 alpha，透明区不铺底会变黑，视觉摘要会误判成暗部。
   *
   * @param {number} [maxEdge=1024] 返回值的 width/height 仍是文档原始尺寸（坐标映射要用）
   * @param {number} [quality=0.85] 起始 JPEG 质量
   */
  function grabWorkCanvas(maxEdge, quality) {
    maxEdge = maxEdge || 1024;
    const canvas = editorType === 'photocraft'
      ? document.getElementById('photocraft_canvas')
      : editorType === 'lightcraft'
        ? document.getElementById('lightcraft_canvas')
        : editorType === 'cadcraft'
          ? document.getElementById('cadcraft_canvas')
          : null;
    if (!canvas || !canvas.width || !canvas.height) return null;

    const docW = canvas.width;
    const docH = canvas.height;
    const BUDGET = 700 * 1024;
    let edge = Math.min(maxEdge, Math.max(docW, docH));
    let q = quality || 0.85;
    let dataUrl = '';

    for (let attempt = 0; attempt < 4; attempt++) {
      const scale = Math.min(1, edge / Math.max(docW, docH));
      const w = Math.max(1, Math.round(docW * scale));
      const h = Math.max(1, Math.round(docH * scale));
      try {
        const tmp = document.createElement('canvas');
        tmp.width = w;
        tmp.height = h;
        const ctx = tmp.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(canvas, 0, 0, w, h);
        dataUrl = tmp.toDataURL('image/jpeg', q);
      } catch (e) {
        console.warn('[AI Widget] 画布跨域污染，跳过视觉分析:', e.message);
        return null;
      }
      if (dataUrl.length <= BUDGET) break;
      edge = Math.round(edge * 0.75);
      q = Math.max(0.6, q - 0.1);
    }

    return {
      dataUrl,
      // 画布内在分辨率 = 文档尺寸（与 CSS 显示缩放无关）
      width: docW,
      height: docH,
    };
  }

  /**
   * Fallback: execute commands via Canvas 2D for PhotoCraft/LightCraft.
   * Limited but provides basic functionality when Studio is not available.
   */
  function executeCanvasCommands(commands) {
    const canvas = editorType === 'photocraft'
      ? document.getElementById('photocraft_canvas')
      : document.getElementById('lightcraft_canvas');

    if (!canvas) return false;

    const ctx = canvas.getContext('2d');
    if (!ctx) return false;

    let imageData;
    try {
      imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    } catch (e) {
      console.warn('[AI Widget] Canvas tainted, cannot process:', e.message);
      return false;
    }

    const data = imageData.data;
    let applied = 0;

    for (const cmd of commands) {
      if (!cmd.key || typeof cmd.value !== 'number') continue;

      const v = cmd.value;
      const key = cmd.key;

      if (key === 'uExposure') {
        // Adjust brightness
        const factor = Math.pow(2, v);
        for (let i = 0; i < data.length; i += 4) {
          data[i] = Math.min(255, Math.max(0, data[i] * factor));
          data[i + 1] = Math.min(255, Math.max(0, data[i + 1] * factor));
          data[i + 2] = Math.min(255, Math.max(0, data[i + 2] * factor));
        }
        applied++;
      } else if (key === 'uContrast') {
        const factor = (1 + v) * 255 / (255 - v * 255);
        for (let i = 0; i < data.length; i += 4) {
          for (let c = 0; c < 3; c++) {
            data[i + c] = Math.min(255, Math.max(0, (data[i + c] - 128) * factor + 128));
          }
        }
        applied++;
      } else if (key === 'uSaturation') {
        // v=0: normal, v=-1: grayscale, v=1: double saturation
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i], g = data[i + 1], b = data[i + 2];
          const gray = 0.299 * r + 0.587 * g + 0.114 * b;
          data[i] = Math.min(255, Math.max(0, gray + (r - gray) * (1 + v)));
          data[i + 1] = Math.min(255, Math.max(0, gray + (g - gray) * (1 + v)));
          data[i + 2] = Math.min(255, Math.max(0, gray + (b - gray) * (1 + v)));
        }
        applied++;
      } else if (key === 'uTemp') {
        // Color temperature: positive=warm, negative=cool
        const w = Math.abs(v) * 50;
        if (v > 0) {
          for (let i = 0; i < data.length; i += 4) {
            data[i] = Math.min(255, data[i] + w);           // R up
            data[i + 2] = Math.max(0, data[i + 2] - w * 0.5); // B down
          }
        } else {
          for (let i = 0; i < data.length; i += 4) {
            data[i + 2] = Math.min(255, data[i + 2] + w);     // B up
            data[i] = Math.max(0, data[i] - w * 0.5);           // R down
          }
        }
        applied++;
      } else if (key === 'uHighlights') {
        const factor = v > 0 ? (1 + v * 0.5) : (1 - v * 0.3);
        for (let i = 0; i < data.length; i += 4) {
          for (let c = 0; c < 3; c++) {
            if (data[i + c] > 150) {
              data[i + c] = Math.min(255, Math.max(0, data[i + c] * factor));
            }
          }
        }
        applied++;
      } else if (key === 'uShadows') {
        const factor = v > 0 ? (1 + v * 0.5) : (1 - v * 0.3);
        for (let i = 0; i < data.length; i += 4) {
          for (let c = 0; c < 3; c++) {
            if (data[i + c] < 100) {
              data[i + c] = Math.min(255, Math.max(0, data[i + c] * factor));
            }
          }
        }
        applied++;
      } else if (key === 'uTint') {
        const w = v * 40;
        for (let i = 0; i < data.length; i += 4) {
          // Positive=toward magenta (less green), negative=toward green
          data[i + 1] = Math.min(255, Math.max(0, data[i + 1] - w));
        }
        applied++;
      } else if (key === 'uVignette') {
        // Vignette effect
        const cx = canvas.width / 2, cy = canvas.height / 2;
        const maxDist = Math.sqrt(cx * cx + cy * cy);
        const strength = Math.abs(v) * 0.5;
        for (let y = 0; y < canvas.height; y++) {
          for (let x = 0; x < canvas.width; x++) {
            const idx = (y * canvas.width + x) * 4;
            const dist = Math.sqrt((x - cx) ** 2 + (y - cy) ** 2);
            const factor = v > 0
              ? 1 - strength * Math.pow(dist / maxDist, 2)
              : 1 + Math.abs(v) * strength * Math.pow(dist / maxDist, 2) * 0.3;
            data[idx] = Math.min(255, Math.max(0, data[idx] * factor));
            data[idx + 1] = Math.min(255, Math.max(0, data[idx + 1] * factor));
            data[idx + 2] = Math.min(255, Math.max(0, data[idx + 2] * factor));
          }
        }
        applied++;
      } else if (key === 'uGrain') {
        // Add film grain
        const amount = v * 30;
        for (let i = 0; i < data.length; i += 4) {
          const noise = (Math.random() - 0.5) * amount;
          data[i] = Math.min(255, Math.max(0, data[i] + noise));
          data[i + 1] = Math.min(255, Math.max(0, data[i + 1] + noise));
          data[i + 2] = Math.min(255, Math.max(0, data[i + 2] + noise));
        }
        applied++;
      }
    }

    if (applied > 0) {
      ctx.putImageData(imageData, 0, 0);
    }
    return applied > 0;
  }

  /**
   * Execute commands — routes to the appropriate execution method.
   * Tries PhotoCraft AI Bridge first, then Studio (legacy), then Canvas 2D fallback.
   */
  // CAD 执行器：命令走引擎桥 window.execute_command(id, paramsJson)，
  // 与 PhotoCraft 同形（桥把请求入队，下一帧 Shell::logic() 执行；Promise 不 settle，
  // 靠 request_repaint 冲刷队列）。CAD 是 2D 绘图命令域（LINE/CIRCLE/RECTANG/ERASE…）。
  async function executeCadCommands(commands) {
    var b = (typeof window.wasmBindings === 'object' && window.wasmBindings) ? window.wasmBindings : {};
    var exec = (typeof window.execute_command === 'function') ? window.execute_command
      : (typeof b.execute_command === 'function' ? b.execute_command : null);
    if (!exec) return false;
    var rp = (typeof window.request_repaint === 'function') ? window.request_repaint
      : (typeof b.request_repaint === 'function' ? b.request_repaint : null);
    function submit(id, params) {
      var p = exec(id, JSON.stringify(params || {}));
      if (p && typeof p.catch === 'function') p.catch(function (e) { console.warn('[CAD bridge] rejected:', e && e.message); });
      if (rp) rp();
    }
    var applied = 0;
    for (var i = 0; i < (commands || []).length; i++) {
      var cmd = commands[i];
      if (cmd && typeof cmd.id === 'string' && cmd.id) {
        submit(cmd.id, (cmd.params && typeof cmd.params === 'object') ? cmd.params : {});
        applied++;
      }
    }
    return applied > 0;
  }

  async function executeCommands(commands) {
    // CAD：走引擎命令桥 execute_command（2D 绘图命令域）。
    if (editorType === 'cadcraft') {
      return await executeCadCommands(commands);
    }
    // 0. LightCraft：它有自己的 develop.set，别走 Canvas 降级（那是给 Studio 的）
    if (editorType === 'lightcraft' && hasLightCraft()) {
      return await executeLightCraftCommands(commands);
    }

    // 1. Try PhotoCraft AI Bridge (new API)
    if (editorType === 'photocraft' && hasPhotoCraftAIBridge()) {
      return await executePhotoCraftCommands(commands);
    }

    // 2. Try Studio (legacy, will be removed)
    if (editorType === 'studio') {
      return executeStudioCommands(commands);
    }

    // 3. Fallback: Canvas 2D
    if (editorType === 'photocraft' || editorType === 'lightcraft') {
      return executeCanvasCommands(commands);
    }
    return false;
  }

  // ── CSS ──
  // 深色主题：三个编辑器（PhotoCraft #1a1d21 / CADCraft #22282f / LightCraft #1a1a1a）
  // 都是深色，原来的暖米色面板（#f7f3ea）贴在旁边非常跳，这是"丑"的主因。
  // 现在面板取编辑器同色域 + 玻璃拟态，融入而不抢戏。
  const css = `
    /* ── 悬浮球（收起态，可拖拽，位置记忆）── */
    #ai-orb{position:fixed;z-index:99999;right:22px;bottom:22px;width:56px;height:56px;
      border-radius:50%;border:none;cursor:pointer;display:flex;align-items:center;justify-content:center;
      background:radial-gradient(120% 120% at 30% 25%,#6d9bff 0%,#5b8def 38%,#7b5cf0 78%,#8b5cf6 100%);
      box-shadow:0 8px 26px rgba(91,141,239,.42),0 2px 8px rgba(0,0,0,.35);
      color:#fff;transition:transform .18s,box-shadow .18s,opacity .2s;
      user-select:none;-webkit-user-select:none;touch-action:none}
    #ai-orb:hover{transform:scale(1.06);box-shadow:0 10px 32px rgba(91,141,239,.55),0 2px 8px rgba(0,0,0,.35)}
    #ai-orb.hidden{display:none}
    #ai-orb .glyph{width:26px;height:26px;pointer-events:none;display:block}
    #ai-orb::after{content:"";position:absolute;inset:-3px;border-radius:50%;
      border:2px solid rgba(123,92,240,.55);opacity:0}
    #ai-orb.busy::after{animation:ai-orb-pulse 1.6s ease-out infinite}
    @keyframes ai-orb-pulse{0%{opacity:.7;transform:scale(.92)}70%{opacity:0;transform:scale(1.35)}100%{opacity:0}}

    /* ── 悬浮卡片（展开态，从球位置弹出）── */
    #ai-widget-panel{position:fixed;z-index:99998;right:22px;bottom:90px;width:380px;height:min(560px,72vh);
      background:rgba(26,29,33,.96);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);
      color:#e8e6e3;border:1px solid rgba(255,255,255,.09);border-radius:20px;
      display:flex;flex-direction:column;
      box-shadow:0 24px 60px rgba(0,0,0,.55);overflow:hidden;
      transform-origin:bottom right;transform:scale(.6);opacity:0;visibility:hidden;pointer-events:none;
      transition:transform .2s cubic-bezier(.22,.61,.36,1),opacity .18s,visibility .2s}
    #ai-widget-panel.open{transform:scale(1);opacity:1;visibility:visible;pointer-events:auto}
    @media (max-width:760px){#ai-widget-panel{width:min(380px,94vw);right:12px;bottom:78px;height:min(560px,70vh)}}

    /* ── 顶栏：标题 + 连接态 + 收起 ── */
    #ai-widget-header{display:flex;align-items:center;gap:8px;padding:12px 14px 10px;
      border-bottom:1px solid rgba(255,255,255,.06);flex-shrink:0}
    #ai-widget-header .title{font-size:13.5px;font-weight:600;color:#f0eeea;
      display:flex;align-items:center;gap:7px;flex:1}
    #ai-widget-header .title .mark{width:16px;height:16px;border-radius:5px;flex-shrink:0;
      background:linear-gradient(135deg,#5b8def,#8b5cf6)}
    #ai-widget-header .status{display:flex;align-items:center;gap:5px;font-size:10.5px;color:#8a8783}
    #ai-widget-header .dot{width:5px;height:5px;border-radius:50%;background:#6b6f75}
    #ai-widget-header .dot.online{background:#5c9a5c;box-shadow:0 0 0 3px rgba(92,154,92,.16)}
    #ai-widget-header .dot.offline{background:#a34a3a}

    /* ── 状态条：AI 当前"看到"什么 ── */
    #ai-state-bar{display:flex;align-items:center;gap:6px;padding:7px 14px;flex-shrink:0;
      background:rgba(255,255,255,.028);border-bottom:1px solid rgba(255,255,255,.05);
      font-size:11px;color:#8a8783;font-variant-numeric:tabular-nums;line-height:1.4}
    #ai-state-bar .seg{display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
    #ai-state-bar .seg .sd{width:4px;height:4px;border-radius:50%;background:#5d6167;flex-shrink:0}
    #ai-state-bar .seg.has-sel{color:#7ba7d8}
    #ai-state-bar .seg.has-sel .sd{background:#5b8def;box-shadow:0 0 0 2.5px rgba(91,141,239,.18)}
    #ai-state-bar .sep{color:#3d4248}
    #ai-state-bar .grow{flex:1}
    #ai-state-refresh{background:none;border:none;color:#5d6167;cursor:pointer;font-size:12px;
      padding:1px 4px;border-radius:4px;line-height:1}
    #ai-state-refresh:hover{background:rgba(255,255,255,.07);color:#c8c5c0}
    #ai-state-refresh.spin{animation:ai-spin .7s linear infinite}
    @keyframes ai-spin{to{transform:rotate(360deg)}}

    /* ── 消息区 ── */
    #ai-widget-messages{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:13px;min-height:0}
    #ai-widget-messages::-webkit-scrollbar{width:6px}
    #ai-widget-messages::-webkit-scrollbar-thumb{background:rgba(255,255,255,.10);border-radius:3px}

    .msg{font-size:12.5px;line-height:1.62;word-wrap:break-word}
    .msg.user{align-self:flex-end;max-width:84%;background:#2c3037;color:#e8e6e2;
      padding:8px 12px;border-radius:11px 11px 3px 11px}
    .msg.bot{align-self:flex-start;max-width:94%;color:#c4c1bc}
    .msg.bot .who{display:flex;align-items:center;gap:6px;color:#7d7a76;font-size:10.5px;margin-bottom:5px}
    .msg.bot .who .ic{width:13px;height:13px;border-radius:4px;flex-shrink:0;
      background:linear-gradient(135deg,#5b8def,#8b5cf6)}
    .msg.system{align-self:center;color:#6b6f75;font-size:11px;text-align:center;max-width:100%}
    .msg.error{align-self:flex-start;background:rgba(163,74,58,.14);border:1px solid rgba(163,74,58,.28);
      color:#d08a7a;padding:7px 11px;border-radius:9px;font-size:11.5px}

    /* ── 操作轨迹：语义化的步骤，不是命令 id ── */
    .ai-ops{margin-top:8px;display:flex;flex-direction:column;gap:3px}
    .ai-op{display:flex;align-items:baseline;gap:7px;font-size:11.5px;color:#9a9793;line-height:1.5}
    .ai-op .n{width:14px;height:14px;border-radius:4px;background:rgba(91,141,239,.14);
      color:#7ba7d8;font-size:9.5px;display:flex;align-items:center;justify-content:center;
      flex-shrink:0;font-variant-numeric:tabular-nums;position:relative;top:1px}
    .ai-op .lbl{flex:1}
    .ai-op .lbl em{font-style:normal;color:#c8c5c0}
    .ai-op .val{color:#6d8fa8;font-family:ui-monospace,Menlo,monospace;font-size:11px}
    .ai-op .tech{color:#4d5157;font-family:ui-monospace,Menlo,monospace;font-size:10px;margin-left:4px}
    .ai-op.reuse .n{background:rgba(92,154,92,.16);color:#7ab87a}

    /* ── 结果缩略图（可折叠）── */
    .ai-result{margin-top:9px}
    .ai-result summary{display:inline-flex;align-items:center;gap:5px;cursor:pointer;
      color:#6b8fa8;font-size:11px;list-style:none;user-select:none}
    .ai-result summary::-webkit-details-marker{display:none}
    .ai-result summary::before{content:"▸";font-size:9px;transition:transform .15s}
    .ai-result[open] summary::before{transform:rotate(90deg)}
    .ai-result summary:hover{color:#8fb8d8}
    .ai-result .thumb{margin-top:7px;display:block;max-width:180px;border-radius:7px;
      border:1px solid rgba(255,255,255,.10);box-shadow:0 4px 14px rgba(0,0,0,.35)}

    /* ── 附图预览（发送前）── */
    #ai-attach-preview{display:none;align-items:center;gap:8px;padding:8px 14px 0;flex-shrink:0}
    #ai-attach-preview.show{display:flex}
    #ai-attach-preview img{width:42px;height:42px;object-fit:cover;border-radius:6px;
      border:1px solid rgba(255,255,255,.12)}
    #ai-attach-preview .nm{flex:1;font-size:11px;color:#8a8783;overflow:hidden;
      text-overflow:ellipsis;white-space:nowrap}
    #ai-attach-preview .rm{background:none;border:none;color:#6b6f75;cursor:pointer;
      font-size:14px;padding:2px 6px;border-radius:4px;line-height:1}
    #ai-attach-preview .rm:hover{background:rgba(255,255,255,.07);color:#d08a7a}

    /* ── 输入区 ── */
    #ai-widget-input{display:flex;align-items:flex-end;gap:7px;padding:11px 14px 0;flex-shrink:0}
    #ai-input-wrap{flex:1;display:flex;align-items:flex-end;gap:7px;background:#22262b;
      border:1px solid #30353c;border-radius:11px;padding:7px 7px 7px 11px;transition:.15s}
    #ai-input-wrap:focus-within{border-color:#4a5563;background:#252a30}
    #ai-input-wrap.dragover{border-color:#5b8def;background:rgba(91,141,239,.08)}
    #ai-msg-input{flex:1;background:none;border:none;outline:none;color:#e4e2de;
      font-size:12.5px;font-family:inherit;padding:4px 0;resize:none;min-height:20px;max-height:120px;
      line-height:1.5}
    #ai-msg-input::placeholder{color:#65696f}
    #ai-attach-btn{background:none;border:none;color:#6b6f75;cursor:pointer;font-size:15px;
      padding:2px 3px;border-radius:5px;line-height:1;flex-shrink:0}
    #ai-attach-btn:hover{background:rgba(255,255,255,.07);color:#c8c5c0}
    #ai-send-btn{background:#e8e6e2;border:none;color:#1a1d21;width:28px;height:28px;
      border-radius:7px;cursor:pointer;font-size:14px;display:flex;align-items:center;
      justify-content:center;flex-shrink:0;transition:.15s}
    #ai-send-btn:hover:not(:disabled){background:#fff}
    #ai-send-btn:disabled{opacity:.32;cursor:default}

    /* ── 思考等级选择框 ── */
    #ai-reasoning-wrap{display:flex;align-items:center;gap:5px;flex-shrink:0}
    #ai-reasoning-wrap .lbl{font-size:10.5px;color:#7a7e85;white-space:nowrap}
    #ai-reasoning-select{background:#22262b;border:1px solid #30353c;color:#c8c5c0;
      font-size:11.5px;font-family:inherit;border-radius:8px;padding:4px 6px;cursor:pointer;
      outline:none;line-height:1}
    #ai-reasoning-select:hover{border-color:#4a5563;color:#e8e6e3}
    #ai-reasoning-select:focus{border-color:#5b8def}
    #ai-reasoning-select option{background:#22262b;color:#e8e6e3}

    /* ── 底部提示 ── */
    #ai-widget-hint{text-align:center;color:#585c62;font-size:10.5px;padding:8px 14px 12px;
      flex-shrink:0;line-height:1.5}
    #ai-widget-hint kbd{background:#2c3037;border:1px solid #3a3f47;border-radius:4px;
      padding:1px 4px;font-size:10px;font-family:inherit;color:#8a8783}

    /* ── 忙碌态 ── */
    #ai-widget-panel.busy #ai-msg-input{opacity:.6}
    .ai-typing{display:inline-flex;gap:3px;align-items:center;padding:3px 0}
    .ai-typing i{width:4px;height:4px;border-radius:50%;background:#6b6f75;
      animation:ai-blink 1.3s infinite}
    .ai-typing i:nth-child(2){animation-delay:.18s}
    .ai-typing i:nth-child(3){animation-delay:.36s}
    @keyframes ai-blink{0%,60%,100%{opacity:.28}30%{opacity:1}}
  `;

  // ── Inject CSS ──
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  // ── Inject HTML ──
  // 无悬浮球：抽屉收起时用右侧竖条手柄唤起
  const orb = document.createElement('button');
  orb.id = 'ai-orb';
  orb.title = 'AI 助手（可拖动）';
  orb.innerHTML = '<svg class="glyph" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
    + '<path d="M12 2.5l1.9 5.1 5.1 1.9-5.1 1.9L12 16.5l-1.9-5.1L5 9.5l5.1-1.9L12 2.5z" fill="#fff" opacity=".95"/>'
    + '<path d="M18.5 14l.9 2.3 2.3.9-2.3.9-.9 2.3-.9-2.3-2.3-.9 2.3-.9.9-2.3z" fill="#fff" opacity=".8"/></svg>';
  document.body.appendChild(orb);

  const panel = document.createElement('div');
  panel.id = 'ai-widget-panel';
  panel.innerHTML = `
    <div id="ai-widget-header">
      <span class="title"><span class="mark"></span>AI 助手</span>
      <span class="status"><span class="dot" id="ai-widget-dot"></span><span id="ai-widget-status-text">连接中</span></span>
    </div>

    <!-- 状态条：AI 当前"看到"什么。有选区时会高亮，因为它会改变 AI 的行为。
         每轮对话前自动刷新，也可以点 ⟳ 手动刷。 -->
    <div id="ai-state-bar">
      <span class="seg" id="ai-state-layers"><span class="sd"></span><span class="t">—</span></span>
      <span class="sep">·</span>
      <span class="seg" id="ai-state-mask"><span class="sd"></span><span class="t">—</span></span>
      <span class="sep">·</span>
      <span class="seg" id="ai-state-sel"><span class="sd"></span><span class="t">—</span></span>
      <span class="grow"></span>
      <button id="ai-state-refresh" title="重新读取文档状态">⟳</button>
    </div>

    <div id="ai-widget-messages">
      <div class="msg system">直接描述你想要的效果，AI 助手会在编辑器里实时执行</div>
    </div>

    <!-- 附图预览（选中文件后出现在输入框上方）-->
    <div id="ai-attach-preview">
      <img id="ai-attach-thumb" alt="">
      <span class="nm" id="ai-attach-name"></span>
      <button class="rm" id="ai-attach-remove" title="移除">✕</button>
    </div>

    <div id="ai-widget-input">
      <div id="ai-input-wrap">
        <textarea id="ai-msg-input" rows="1" placeholder="描述你的需求…" disabled></textarea>
        <label id="ai-reasoning-wrap" title="思考等级：越高越准但越慢">
          <span class="lbl">思考等级</span>
          <select id="ai-reasoning-select">
            <option value="low">低</option>
            <option value="medium">中</option>
            <option value="high">高</option>
          </select>
        </label>
        <button id="ai-attach-btn" title="附图（也可拖拽或粘贴）">📎</button>
        <button id="ai-stop-btn" title="停止" style="display:none;background:#7a3b3b;border:none;color:#fff;width:28px;height:28px;border-radius:8px;cursor:pointer;font-size:13px;line-height:1">■</button>
        <button id="ai-send-btn" disabled>↑</button>
      </div>
    </div>
    <div id="ai-widget-hint">💡 <kbd>Ctrl</kbd>+<kbd>Z</kbd> 可撤销任意一步 · 支持拖图/粘贴</div>
    <input type="file" id="ai-file-input" accept="image/*" hidden>
  `;
  document.body.appendChild(panel);

  // 抽屉固定右侧，无需定位（保留空函数供旧调用点）
  function placePanel() {}

  // ── DOM refs ──
  const dot = document.getElementById('ai-widget-dot');
  const statusText = document.getElementById('ai-widget-status-text');
  const messagesEl = document.getElementById('ai-widget-messages');
  const msgInput = document.getElementById('ai-msg-input');
  const sendBtn = document.getElementById('ai-send-btn');
  const stopBtn = document.getElementById('ai-stop-btn');
  const attachBtn = document.getElementById('ai-attach-btn');
  const fileInput = document.getElementById('ai-file-input');
  const attachPreview = document.getElementById('ai-attach-preview');
  const attachThumb = document.getElementById('ai-attach-thumb');
  const attachName = document.getElementById('ai-attach-name');
  const attachRemove = document.getElementById('ai-attach-remove');
  const stateLayers = document.getElementById('ai-state-layers');
  const stateMask = document.getElementById('ai-state-mask');
  const stateSel = document.getElementById('ai-state-sel');
  const stateRefresh = document.getElementById('ai-state-refresh');

  // ── agent 主动观察工作区（经 WS 往返）：按编辑器回结构化数据，或截图 ──
  async function collectWorkspaceState(kind) {
    try {
      if (kind === 'screenshot') {
        const shot = grabWorkCanvas(1024, 0.82);
        return shot ? { kind: 'screenshot', image: shot.dataUrl, w: shot.width, h: shot.height }
                    : { kind: 'screenshot', error: 'no canvas' };
      }
      if (editorType === 'cadcraft') {
        let d = null;
        if (window.cadcraft && typeof window.cadcraft.docInspect === 'function')
          d = await window.cadcraft.docInspect({ entities: true, limit: 60 });
        else if (window.cadcraft && typeof window.cadcraft.request === 'function')
          d = await window.cadcraft.request('drawing.inspect', { entities: true, limit: 60 });
        return { kind: 'state', editor: 'cadcraft', drawing: d };
      }
      if (editorType === 'lightcraft') {
        let vals = null;
        try { vals = JSON.parse(await window.lightcraft.command('develop.get', '{}')); } catch (e) { vals = null; }
        return { kind: 'state', editor: 'lightcraft', values: vals };
      }
      const snap = await inspectDocumentState();
      return { kind: 'state', editor: editorType, doc: snap };
    } catch (e) {
      return { kind: kind, error: (e && e.message) || 'inspect failed' };
    }
  }
  async function handleAgentInspect(msg) {
    const data = await collectWorkspaceState(msg.kind || 'state');
    try { ws.send(JSON.stringify({ type: 'agent_inspect_result', reqId: msg.reqId, data })); }
    catch (e) { console.warn('[AI Widget] agent_inspect reply failed:', e && e.message); }
  }
  // agent 主动执行引擎命令（act）：支持单条 {id,params} 或批量 {commands:[...]}，立即作用到画布。
  async function handleAgentExecute(msg) {
    // LightCraft 没有 window.execute_command，只有 window.lightcraft.command(id, jsonStr)；单独走它。
    if (editorType === 'lightcraft' && hasLightCraft()) {
      var lout = { ok: false };
      try {
        var llist = Array.isArray(msg.commands) ? msg.commands : [{ id: msg.id, params: msg.params || {} }];
        var lapplied = 0, lerrors = [];
        for (var li = 0; li < llist.length; li++) {
          var lc = llist[li];
          if (!lc || typeof lc.id !== 'string' || !lc.id) continue;
          try {
            var lp = window.lightcraft.command(lc.id, JSON.stringify(lc.params || {}));
            if (lp && typeof lp.then === 'function') await lp;
            lapplied++;
          } catch (e2) { lerrors.push(lc.id + ':' + (e2 && e2.message)); }
        }
        lout = { ok: lerrors.length === 0, applied: lapplied };
        if (lerrors.length) lout.errors = lerrors;
      } catch (e) { lout = { ok: false, error: (e && e.message) || 'lightcraft execute failed' }; }
      try { ws.send(JSON.stringify({ type: 'agent_execute_result', reqId: msg.reqId, data: lout })); }
      catch (e) { console.warn('[AI Widget] agent_execute(light) reply failed:', e && e.message); }
      return;
    }
    var b = (window.wasmBindings && typeof window.wasmBindings === 'object') ? window.wasmBindings : {};
    var exec = (typeof window.execute_command === 'function') ? window.execute_command
      : (typeof b.execute_command === 'function' ? b.execute_command : null);
    var rp = (typeof window.request_repaint === 'function') ? window.request_repaint
      : (typeof b.request_repaint === 'function' ? b.request_repaint : null);
    var out = { ok: false };
    try {
      if (!exec) throw new Error('引擎 execute_command 不可用');
      var list = Array.isArray(msg.commands) ? msg.commands : [{ id: msg.id, params: msg.params || {} }];
      var applied = 0, errors = [];
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (!c || typeof c.id !== 'string' || !c.id) continue;
        try { var p = exec(c.id, JSON.stringify(c.params || {})); if (p && typeof p.catch === 'function') p.catch(function () {}); applied++; }
        catch (e) { errors.push(c.id + ':' + (e && e.message)); }
      }
      if (rp) rp();
      out = { ok: errors.length === 0, applied: applied };
      if (errors.length) out.errors = errors;
    } catch (e) { out = { ok: false, error: (e && e.message) || 'execute failed' }; }
    try { ws.send(JSON.stringify({ type: 'agent_execute_result', reqId: msg.reqId, data: out })); }
    catch (e) { console.warn('[AI Widget] agent_execute reply failed:', e && e.message); }
  }

  // ── WebSocket ──
  async function connectWS() {
    if (ws && ws.readyState <= 1) return;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    await baseReady;   // 先定好走站内 /ai 还是走隧道，再连

    ws = new WebSocket(WS_URL);

    ws.onopen = () => {
      setStatus('online', '已连接');
      reconnectAttempts = 0;
      msgInput.disabled = false;
      sendBtn.disabled = false;
      // 心跳保活：服务端已实现 ping→pong，双向流量可重置 nginx 的空闲超时，避免每小时被掐断重连。
      if (wsPingTimer) clearInterval(wsPingTimer);
      wsPingTimer = setInterval(function () {
        if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify({ type: 'ping' })); } catch (e) {} }
      }, 30000);
      console.log('[AI Widget] WebSocket connected');
    };

    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg && msg.type === 'agent_inspect') { handleAgentInspect(msg); return; }
        if (msg && msg.type === 'agent_execute') { handleAgentExecute(msg); return; }
        handleServerMsg(msg);
      } catch (err) {
        console.error('[AI Widget] Message parse error:', err);
      }
    };

    ws.onclose = () => {
      if (wsPingTimer) { clearInterval(wsPingTimer); wsPingTimer = null; }
      setStatus('offline', '已断开');
      scheduleReconnect();
    };

    ws.onerror = (e) => {
      console.error('[AI Widget] WebSocket error:', e);
      if (wsPingTimer) { clearInterval(wsPingTimer); wsPingTimer = null; }
      setStatus('offline', '已断开');
      // onerror 后通常紧跟 onclose，但为防个别浏览器不触发 onclose，这里也排重连。
      scheduleReconnect();
    };
  }

  function scheduleReconnect() {
    // 不再设次数上限：服务端重启后一定会回来，退避封顶 15s 一直重试，
    // 避免“重启几次就永久显示已断开”。
    reconnectAttempts++;
    const delay = Math.min(1000 * reconnectAttempts, 15000);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWS();
    }, delay);
  }

  function setStatus(state, text) {
    dot.className = 'dot ' + state;
    statusText.textContent = text;
  }

  // 点状态灯/文字可立即重连（万一卡在“已断开”，手动触发一次）。
  [dot, statusText].forEach(function (el) {
    if (!el) return;
    el.style.cursor = 'pointer';
    el.title = '点击重连';
    el.addEventListener('click', function () { reconnectAttempts = 0; setStatus('connecting', '重连中…'); connectWS(); });
  });

  // ── Messages ──
  function addMsg(role, html) {
    const el = document.createElement('div');
    el.className = 'msg ' + role;
    el.innerHTML = html;
    messagesEl.appendChild(el);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return el;
  }

  // ══════════════════════════════════════════════════════════════════
  // 状态条：把 inspectDocumentState() 的结果显示出来
  // 让用户知道"AI 现在看到的是什么" —— AI 做错时能立刻看出原因
  // （比如它以为有选区，其实没有）。
  // ══════════════════════════════════════════════════════════════════

  function setStateSeg(el, text, highlight) {
    if (!el) return;
    const t = el.querySelector('.t');
    if (t) t.textContent = text;
    el.classList.toggle('has-sel', !!highlight);
  }

  function renderStateBar(snap) {
    if (!snap) {
      setStateSeg(stateLayers, '状态未知');
      setStateSeg(stateMask, '—');
      setStateSeg(stateSel, '—');
      return;
    }
    // 图层
    const n = typeof snap.layerCount === 'number' ? snap.layerCount : null;
    setStateSeg(stateLayers, n === null ? '—' : n + ' 层');

    // 蒙版
    const masked = (snap.layers || []).filter(function (L) { return L.hasMask; }).length;
    setStateSeg(stateMask, masked ? masked + ' 蒙版' : '无蒙版');

    // 选区（有选区时高亮，因为它改变 AI 行为）
    if (snap.hasSelection) {
      setStateSeg(stateSel, '有选区', true);
    } else {
      setStateSeg(stateSel, '无选区');
    }
  }

  let lastSnap = null;
  let stateBusy = false;

  async function refreshStateBar(silent) {
    if (stateBusy) return lastSnap;
    stateBusy = true;
    if (!silent && stateRefresh) stateRefresh.classList.add('spin');
    try {
      const snap = await inspectDocumentState(3500);
      lastSnap = snap;
      renderStateBar(snap);
      return snap;
    } finally {
      stateBusy = false;
      if (stateRefresh) stateRefresh.classList.remove('spin');
    }
  }

  if (stateRefresh) {
    stateRefresh.addEventListener('click', function () { refreshStateBar(false); });
  }

  // ══════════════════════════════════════════════════════════════════
  // 操作轨迹：把命令 id 翻译成人话
  // 用户不需要看 select.subject，需要知道"AI 自动识别了天空"还是"用了你的选区"
  // ══════════════════════════════════════════════════════════════════

  /** 命令 id → 人类可读的步骤描述。返回 { label, value?, tech } */
  function describeCommand(id, params) {
    const p = params || {};
    const map = {
      'select.subject':        { label: '自动识别主体' },
      'select.focusArea':      { label: '自动识别焦点区域' },
      'select.object':         { label: '按对象选择' },
      'select.rect':           { label: '框选区域', value: (p.width && p.height) ? p.width + '×' + p.height : '' },
      'select.quick':          { label: '套索选区' },
      'select.all':            { label: '全选' },
      'select.deselect':       { label: '取消选区' },
      'select.inverse':        { label: '反选' },
      'layer.layerMask.revealSelection': { label: '建立蒙版（基于选区）', reuse: true },
      'layer.layerMask.revealAll':       { label: '建立蒙版（全显）' },
      'layer.layerMask.hideAll':         { label: '建立蒙版（全隐）' },
      'layer.vectorMask.add':            { label: '添加矢量蒙版' },
      'layer.createClippingMask':        { label: '创建剪贴蒙版' },
      'layer.newAdjustmentLayer.brightnessContrast': { label: '亮度/对比度', value: fmtPairs(p, ['brightness', 'contrast']) },
      'layer.newAdjustmentLayer.levels':             { label: '色阶' },
      'layer.newAdjustmentLayer.curves':             { label: '曲线' },
      'layer.newAdjustmentLayer.hueSaturation':      { label: '色相/饱和度', value: fmtPairs(p, ['hue', 'saturation', 'lightness']) },
      'layer.newAdjustmentLayer.selectiveColor':     { label: '可选颜色' },
      'layer.newAdjustmentLayer.colorBalance':       { label: '色彩平衡' },
      'layer.newAdjustmentLayer.photoFilter':        { label: '照片滤镜' },
      'layer.newAdjustmentLayer.blackWhite':         { label: '黑白' },
      'layer.newAdjustmentLayer.gradientMap':        { label: '渐变映射' },
      'image.adjustments.brightnessContrast': { label: '调整亮度/对比度', value: fmtPairs(p, ['brightness', 'contrast']) },
      'image.adjustments.hueSaturation':      { label: '调整色相/饱和度', value: fmtPairs(p, ['hue', 'saturation', 'lightness']) },
      'image.adjustments.levels':             { label: '调整色阶' },
      'image.adjustments.curves':             { label: '调整曲线' },
      'image.adjustments.blackWhite':         { label: '转为黑白' },
      'image.adjustments.colorBalance':       { label: '调整色彩平衡' },
      'image.adjustments.photoFilter':        { label: '照片滤镜' },
      'image.adjustments.vibrance':           { label: '调整自然饱和度', value: fmtPairs(p, ['vibrance']) },
      'image.adjustments.exposure':           { label: '调整曝光', value: fmtPairs(p, ['exposure']) },
      'edit.undo':             { label: '撤销' },
      'edit.redo':             { label: '重做' }
    };

    const hit = map[id];
    if (hit) return { label: hit.label, value: hit.value || '', tech: id, reuse: !!hit.reuse };

    // 兜底：把 id 转成可读片段（image.adjustments.xxx → 调整 xxx）
    let fallback = id;
    if (id.indexOf('image.adjustments.') === 0) fallback = '调整 ' + id.slice(18);
    else if (id.indexOf('layer.newAdjustmentLayer.') === 0) fallback = '新建 ' + id.slice(26);
    else if (id.indexOf('filter.') === 0) fallback = '滤镜 ' + id.slice(7);
    return { label: fallback, value: '', tech: id };
  }

  function fmtPairs(params, keys) {
    const out = [];
    for (const k of keys) {
      const v = params[k];
      if (typeof v === 'number' && v !== 0) out.push((v > 0 ? '+' : '') + v);
    }
    return out.join(' / ');
  }

  /** 渲染一组操作轨迹 HTML */
  function renderOpsHtml(commands) {
    if (!commands || !commands.length) return '';
    const rows = [];
    let n = 0;
    for (const cmd of commands) {
      const id = cmd && cmd.id;
      if (!id) continue;
      // 折叠：连续相同 id 合并
      const prev = rows.length ? rows[rows.length - 1] : null;
      if (prev && prev.tech === id) { prev.count++; continue; }
      n++;
      const d = describeCommand(id, cmd.params);
      rows.push({ n: n, label: d.label, value: d.value, tech: d.tech, reuse: d.reuse, count: 1 });
    }
    if (!rows.length) return '';

    const html = rows.map(function (r) {
      const cnt = r.count > 1 ? ' ×' + r.count : '';
      const val = r.value ? '<span class="val">' + escapeHtml(r.value) + '</span>' : '';
      return '<div class="ai-op' + (r.reuse ? ' reuse' : '') + '" title="' + escapeHtml(r.tech) + '">'
        + '<span class="n">' + r.n + '</span>'
        + '<span class="lbl">' + escapeHtml(r.label) + cnt + '</span>'
        + val
        + '</div>';
    }).join('');

    return '<div class="ai-ops">' + html + '</div>';
  }

  // ══════════════════════════════════════════════════════════════════
  // 结果缩略图：执行完抓一张，贴在对话里
  // 多轮编辑时能往回翻看"这一步之后长什么样"
  // ══════════════════════════════════════════════════════════════════

  function renderResultThumb(el) {
    if (!el) return;
    try {
      const shot = grabWorkCanvas(360, 0.7);
      if (!shot || !shot.dataUrl) return;
      const details = document.createElement('details');
      details.className = 'ai-result';
      details.innerHTML = '<summary>查看结果</summary>'
        + '<img class="thumb" src="' + shot.dataUrl + '" alt="调整结果">';
      el.appendChild(details);
      messagesEl.scrollTop = messagesEl.scrollHeight;
    } catch (e) { /* 抓图失败不影响对话 */ }
  }

  // ══════════════════════════════════════════════════════════════════
  // 附图：点选 / 拖拽 / 粘贴
  // ══════════════════════════════════════════════════════════════════

  let attachedImage = null;   // { dataUrl, name }

  function setAttached(dataUrl, name) {
    attachedImage = { dataUrl: dataUrl, name: name || '图片' };
    if (attachThumb) attachThumb.src = dataUrl;
    if (attachName) attachName.textContent = attachedImage.name;
    if (attachPreview) attachPreview.classList.add('show');
  }

  function clearAttached() {
    attachedImage = null;
    if (attachPreview) attachPreview.classList.remove('show');
    if (attachThumb) attachThumb.removeAttribute('src');
    if (fileInput) fileInput.value = '';
  }

  function readFileAsDataUrl(file) {
    return new Promise(function (resolve, reject) {
      const fr = new FileReader();
      fr.onload = function () { resolve(fr.result); };
      fr.onerror = function () { reject(fr.error); };
      fr.readAsDataURL(file);
    });
  }

  async function handleImageFile(file) {
    if (!file || !file.type || file.type.indexOf('image/') !== 0) return;
    // 大图先压一下，避免 base64 过大拖慢请求
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const img = new Image();
      img.onload = function () {
        const MAX = 1600;
        const scale = Math.min(1, MAX / Math.max(img.width, img.height));
        if (scale >= 1) { setAttached(dataUrl, file.name); return; }
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * scale);
        c.height = Math.round(img.height * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        setAttached(c.toDataURL('image/jpeg', 0.86), file.name);
      };
      img.onerror = function () { setAttached(dataUrl, file.name); };
      img.src = dataUrl;
    } catch (e) {
      console.warn('[AI Widget] 附图读取失败:', e);
    }
  }

  if (attachBtn) attachBtn.addEventListener('click', function () { fileInput && fileInput.click(); });
  if (fileInput) fileInput.addEventListener('change', function () {
    if (fileInput.files && fileInput.files[0]) handleImageFile(fileInput.files[0]);
  });
  if (attachRemove) attachRemove.addEventListener('click', clearAttached);

  // 拖拽到面板任意位置
  (function setupDrop() {
    const target = document.getElementById('ai-widget-panel');
    if (!target) return;
    ['dragenter', 'dragover'].forEach(function (ev) {
      target.addEventListener(ev, function (e) {
        if (!e.dataTransfer || !e.dataTransfer.types) return;
        if (Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') === -1) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        const w = document.getElementById('ai-input-wrap');
        if (w) w.classList.add('dragover');
      });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      target.addEventListener(ev, function () {
        const w = document.getElementById('ai-input-wrap');
        if (w) w.classList.remove('dragover');
      });
    });
    target.addEventListener('drop', function (e) {
      if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files[0]) return;
      e.preventDefault();
      handleImageFile(e.dataTransfer.files[0]);
    });
  })();

  // 粘贴图片
  document.addEventListener('paste', function (e) {
    const panelEl = document.getElementById('ai-widget-panel');
    if (!panelEl || !panelEl.classList.contains('open')) return;
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type && items[i].type.indexOf('image/') === 0) {
        const f = items[i].getAsFile();
        if (f) { e.preventDefault(); handleImageFile(f); return; }
      }
    }
  });

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function(c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /**
   * 把命令列表渲染成人类可读的操作轨迹。
   * 用户不需要看 image.adjustments.hueSaturation 这种 id，需要知道
   * "AI 自动识别了主体 → 建立蒙版 → 提亮 +20" 这几步。
   */
  function formatCommandsHtml(commands) {
    if (!commands || !commands.length) return '';
    // 新形状 { id, params } → 语义步骤
    const native = commands.filter(function (c) { return c && typeof c.id === 'string' && c.id; });
    if (native.length) return renderOpsHtml(native);
    // 旧 Studio 形状 { key, value } 兜底（后端早已只吐原生命令，留个保险）
    let html = '<div class="ai-ops">';
    for (const cmd of commands) {
      if (cmd && typeof cmd.value === 'number') {
        html += '<div class="ai-op"><span class="n">·</span>'
          + '<span class="lbl">' + escapeHtml(cmd.key) + '</span>'
          + '<span class="val">' + cmd.value.toFixed(2) + '</span></div>';
      }
    }
    return html + '</div>';
  }

  function handleServerMsg(msg) {
    switch (msg.type) {
      case 'ack':
        addMsg('system', '📨 任务已提交');
        break;
      case 'thinking':
        addMsg('bot', '🤔 ' + msg.thought);
        break;
      case 'command':
        addMsg('bot', '🎯 ' + msg.explanation + formatCommandsHtml(msg.commands));
        break;
      case 'error':
        isProcessing = false;
        sendBtn.disabled = false;
        addMsg('error', '❌ ' + (msg.message || msg.code));
        break;
    }
  }

  // ── CAD 命令清单（前端实时从引擎取，喂给后端做候选/校验）──
  // CAD 命令域与 photo/light 完全不同，且没有服务端 CLI。上游 CAD 引擎在启动时会
  // 注入 window.cadcraft（craft_web_api PageApi），其 commands() 走 engine.commands，
  // 返回真实 CAD 命令清单。这里取回来缓存，随 /api/parse 上传给后端。
  let cadCommandsCache = null;
  async function ensureCadCommands(force) {
    if (editorType !== 'cadcraft') return null;
    if (cadCommandsCache && !force) return cadCommandsCache;
    const waitApi = async function () {
      for (let i = 0; i < 40; i++) {
        if (window.cadcraft && typeof window.cadcraft.commands === 'function') return true;
        await new Promise(function (r) { setTimeout(r, 100); });
      }
      return false;
    };
    if (!(await waitApi())) return null;
    // 引擎刚起时 commands() 可能返回空数组——重试到非空再缓存，最多 ~4s。
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        const list = await window.cadcraft.commands();
        const arr = Array.isArray(list) ? list
          : (list && Array.isArray(list.commands) ? list.commands : []);
        const norm = arr
          .filter(function (c) { return c && typeof c.id === 'string' && c.id; })
          .map(function (c) {
            return {
              id: c.id,
              label: typeof c.label === 'string' ? c.label : '',
              menu: c.menu || [],
              aliases: c.aliases || [],
              params: typeof c.params === 'string' ? c.params : (c.params ? JSON.stringify(c.params) : ''),
            };
          });
        if (norm.length) { cadCommandsCache = norm; return norm; }
      } catch (e) { /* 引擎未就绪，重试 */ }
      await new Promise(function (r) { setTimeout(r, 350); });
    }
    return null;
  }

  // ── CAD 工程图结构化数据（drawing.inspect，比截图小且精确）──
  // CAD 的"图"底层是实体+几何数据，不是像素。引擎控制通道暴露
  // window.cadcraft.docInspect() / request('drawing.inspect') → 图纸摘要 + 实体(handle/kind/几何)。
  // 把它整理成 docStateText 文本喂给 harness（后端按文本注入，不走 photocraft 的图层解析分支）。
  async function ensureCadDocState() {
    if (editorType !== 'cadcraft') return null;
    try {
      if (window.cadcraft && typeof window.cadcraft.docInspect === 'function')
        return await window.cadcraft.docInspect({ entities: true, limit: 60 });
      if (window.cadcraft && typeof window.cadcraft.request === 'function')
        return await window.cadcraft.request('drawing.inspect', { entities: true, limit: 60 });
    } catch (e) { return null; }
    return null;
  }
  function cadDocStateText(d) {
    if (!d) return null;
    try {
      var lines = [];
      var ents = Array.isArray(d) ? d
        : (d.entities || (d.drawing && d.drawing.entities) || null);
      var summary = d && (d.summary || d.stats || d.drawing && d.drawing.summary);
      if (summary) lines.push('图纸摘要: ' + (typeof summary === 'string' ? summary : JSON.stringify(summary)));
      if (Array.isArray(ents)) {
        var byKind = {};
        for (var i = 0; i < ents.length; i++) {
          var e = ents[i] || {};
          var k = e.kind || e.type || e.command || '?';
          byKind[k] = (byKind[k] || 0) + 1;
        }
        var counts = Object.keys(byKind).map(function (k) { return k + ':' + byKind[k]; }).join(', ');
        lines.push('实体总数: ' + ents.length + (counts ? ' （' + counts + '）' : ''));
        lines.push('实体明细(最多 16 条，精简几何):');
        for (var j = 0; j < Math.min(16, ents.length); j++) {
          lines.push('  - ' + JSON.stringify(ents[j]).slice(0, 160));
        }
        if (ents.length > 16) lines.push('  …（其余 ' + (ents.length - 16) + ' 条略；需要精确坐标请用 inspect kind=state 查询）');
      }
      if (!lines.length) return JSON.stringify(d).slice(0, 2000);
      return lines.join('\n');
    } catch (e) { return null; }
  }

  // ── SSE 流式解析（B1：进度 + 每步文本 + result），失败由调用方回退一次性 POST ──
  async function parseViaStream(payload, onStatus, onDelta, signal) {
    await baseReady;
    const res = await fetch(API_BASE + '/api/parse/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': API_KEY },
      body: JSON.stringify(Object.assign({}, payload, { token: WIDGET_TOKEN, sessionId: CHAT_SESSION })),
      signal: signal,
    });
    if (!res.ok || !res.body || !res.body.getReader) throw new Error('stream HTTP ' + res.status);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let result = null;
    let deltaText = '';
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      buf += dec.decode(r.value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let ev = 'message';
        let data = '';
        frame.split('\n').forEach(function (line) {
          if (line.indexOf('event:') === 0) ev = line.slice(6).trim();
          else if (line.indexOf('data:') === 0) data += line.slice(5).trim();
        });
        if (!data) continue;
        let obj; try { obj = JSON.parse(data); } catch (e) { continue; }
        if (ev === 'status') { if (onStatus) onStatus(obj.text || ''); }
        else if (ev === 'delta') {
          // dsh 的过程叙述文本（工具调用间的想法/说明）→ 交给 onDelta 在面板可见展示。
          if (obj.text && onDelta) onDelta(obj.text);
        }
        else if (ev === 'result') { result = obj; }
        else if (ev === 'error') { throw new Error(obj.message || '解析失败'); }
      }
    }
    if (!result) throw new Error('stream 无 result');
    return result;
  }

  // ── Send (Plan B: parse only, no upload) ──
  async function send() {
    if (isProcessing) return;
    const text = msgInput.value.trim();
    if (!text) return;

    msgInput.value = '';
    isProcessing = true;
    sendBtn.disabled = true;
    if (stopBtn) stopBtn.style.display = '';
    orb.classList.add('busy');
    currentAbort = (typeof AbortController === 'function') ? new AbortController() : null;
    addMsg('user', text);

    try {
      // Plan B: call /api/parse, no image upload needed
      const liveEl = addMsg('system', '🤖 AI 正在分析指令…');

      // 文档当前状态：图层/蒙版/选区。用户可能刚 Ctrl+Z 或手改过，
      // 每轮重读才准（AI 不能靠记忆判断"现在是什么样"）。
      const snap = await inspectDocumentState();
      renderStateBar(snap);   // 顺手刷新状态条，让用户看到 AI 的"视野"
      const payload = { message: text, tool: currentTool, reasoning: currentReasoning };
      if (currentTool === 'cadcraft') {
        const cc = await ensureCadCommands(); if (cc) payload.commands = cc;
        const cdt = cadDocStateText(await ensureCadDocState()); if (cdt) payload.docStateText = cdt;
      }
      if (snap) {
        payload.docState = snap;
        const desc = describeState(snap);
        if (desc) payload.docStateText = desc;
      }

      // 图像来源优先级：用户附的图 > 当前画布截图。
      // 用户附图通常是想"照着这张改"或"把这个东西放进去"，比画布更贴需求。
      if (attachedImage && attachedImage.dataUrl) {
        payload.imageBase64 = attachedImage.dataUrl;
        // 附图时 docSize 仍取画布，坐标换算要按画布来
        const shot0 = grabWorkCanvas();
        if (shot0) payload.docSize = { w: shot0.width, h: shot0.height };
        payload.imageSource = 'user-attachment';
        clearAttached();
      } else {
        const shot = grabWorkCanvas();
        if (shot) {
          payload.imageBase64 = shot.dataUrl;
          payload.docSize = { w: shot.width, h: shot.height };
        }
      }

      // 优先 SSE 流式（实时进度/文本）；不支持或出错则回退一次性 POST /api/parse。
      let data;
      let aborted = false;
      // dsh 过程叙述块：delta 文本追加进去（有内容才显示）。
      const procEl = addMsg('system', '');
      procEl.className = 'msg system';
      procEl.style.cssText = 'white-space:pre-wrap;font-size:12px;color:#9a9a9a;border-left:2px solid rgba(255,255,255,.14);padding:2px 0 2px 8px;display:none';
      try {
        data = await parseViaStream(payload,
          function (t) { if (liveEl) liveEl.textContent = '🤖 ' + t; },
          function (d) { procEl.style.display = ''; procEl.textContent += (procEl.textContent ? '\n' : '') + d; messagesEl.scrollTop = messagesEl.scrollHeight; },
          currentAbort ? currentAbort.signal : undefined);
      } catch (se) {
        if (se && se.name === 'AbortError') {
          aborted = true;
        } else {
          console.warn('[AI Widget] 流式解析失败，回退一次性 POST:', se && se.message);
          await baseReady;
          const res = await fetch(API_BASE + '/api/parse', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': API_KEY },
            body: JSON.stringify(payload),
          });
          data = await res.json();
        }
      }
      if (procEl && !procEl.textContent) procEl.remove();
      if (aborted) { addMsg('system', '⏹ 已停止'); return; }

      if (data.commands && data.commands.length > 0) {
        activeCommands = data.commands;
        addMsg('bot', '🎯 ' + (data.explanation || '已生成调整参数') + formatCommandsHtml(data.commands));

        // Execute commands in browser
        addMsg('system', '⚡ 正在应用到编辑器...');

        const success = await executeCommands(data.commands);
        if (success) {
          const okEl = addMsg('system', '✅ 已应用到编辑器（Ctrl+Z 可撤销）');
          if (editorType === 'lightcraft' && lightcraftUnsupported.length) {
            addMsg('system', 'ℹ️ LightCraft 没有对应控件，这几条跳过了：' + lightcraftUnsupported.join('、'));
          }
          // 抓一张结果缩略图贴在对话里，多轮编辑时能往回翻看
          setTimeout(function () { renderResultThumb(okEl); }, 450);
          // 执行后状态变了（图层/蒙版/选区都可能变），刷新状态条
          setTimeout(function () { refreshStateBar(true); }, 700);
        } else if (editorType === 'lightcraft' && lightcraftUnsupported.length) {
          addMsg('error', '⚠️ LightCraft 没有对应控件，这几条没执行：' + lightcraftUnsupported.join('、') +
            '（能用的有：曝光/对比/高光/阴影/饱和/自然饱和/色温/黑白/清晰度/去雾/锐化/降噪/颗粒/暗角）');
        } else {
          addMsg('error', '⚠️ 无法应用到当前编辑器，请截图保存参数');
        }
      } else if (data.explanation) {
        // agent 可能已通过 execute 工具直接在画布上画好了（commands 为空但有说明）→ 当成功展示。
        addMsg('bot', '🎯 ' + data.explanation);
        setTimeout(function () { refreshStateBar(true); }, 700);
      } else {
        addMsg('error', '❌ ' + (data.explanation || '无法解析指令，请尝试更具体的描述'));
      }
    } catch (err) {
      addMsg('error', '❌ 请求失败: ' + err.message);
    } finally {
      isProcessing = false;
      currentAbort = null;
      orb.classList.remove('busy');
      sendBtn.disabled = false;
      if (stopBtn) stopBtn.style.display = 'none';
    }
  }

  sendBtn.addEventListener('click', send);
  if (stopBtn) stopBtn.addEventListener('click', function () {
    if (currentAbort) { try { currentAbort.abort(); } catch (e) {} }
  });
  msgInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });

  // ── 撤销交给原生 Ctrl+Z（UI 不重复提供按钮）──

  // ── Panel toggle ──
  // ── 悬浮卡片：相对球定位（clamp 到视口）──
  function positionCard() {
    var W = panel.offsetWidth || 380, H = panel.offsetHeight || 560;
    var r = orb.getBoundingClientRect();
    var left = Math.min(Math.max(12, r.left + r.width / 2 - W / 2), Math.max(12, window.innerWidth - W - 12));
    var top = r.top - H - 12;
    if (top < 12) top = Math.min(window.innerHeight - H - 12, r.top + r.height + 12);
    panel.style.right = 'auto'; panel.style.bottom = 'auto';
    panel.style.left = left + 'px'; panel.style.top = Math.max(12, top) + 'px';
    panel.style.transformOrigin = (r.top - H < 12) ? 'bottom center' : 'bottom right';
  }

  async function openPanel() {
    panelOpen = true;
    positionCard();
    panel.classList.add('open');
    orb.classList.add('hidden');
    connectWS();
    // 打开面板就读一次文档状态，让用户立刻看到 AI 的"视野"
    refreshStateBar(true);

    // Detect editor
    const editorName = detectEditor();
    if (editorName) {
      if (!editorGreeted) {
        if (editorType === 'lightcraft') {
          const ok = await lightcraftHasImage();
          addMsg('system', ok
            ? '🔗 已连接 LightCraft（develop.set）'
            : '⚠️ LightCraft 里还没有打开的照片，先导一张进来再说话');
        } else if (editorType === 'photocraft' && hasPhotoCraftAIBridge()) {
          addMsg('system', '🔗 已连接 PhotoCraft AI Bridge（新 API）');
        } else if (editorType === 'photocraft') {
          addMsg('system', '🔗 已连接 PhotoCraft（Canvas 降级模式）');
        } else {
          addMsg('system', '🔗 已连接 ' + editorName + ' 编辑器');
        }
        editorGreeted = true;
      }
      msgInput.disabled = false;
      sendBtn.disabled = false;
      msgInput.placeholder = editorType === 'studio'
        ? '描述你的需求，如：调亮一点、加暖色调、画个房子...'
        : '描述你的需求...';
    } else {
      addMsg('system', '⚠️ 未检测到编辑器，请先打开 PhotoCraft 或 LightCraft 页面');
    }
    msgInput.focus();
  }

  function closePanel() {
    panelOpen = false;
    panel.classList.remove('open');
    orb.classList.remove('hidden');
  }

  // ── 悬浮球：点击展开 / 拖拽改位置（记忆坐标）──
  (function initOrb() {
    try {
      var pos = JSON.parse(localStorage.getItem('ai-orb-pos') || 'null');
      if (pos && typeof pos.left === 'number' && typeof pos.top === 'number') {
        orb.style.right = 'auto'; orb.style.bottom = 'auto';
        orb.style.left = Math.min(Math.max(8, pos.left), window.innerWidth - 64) + 'px';
        orb.style.top = Math.min(Math.max(8, pos.top), window.innerHeight - 64) + 'px';
      }
    } catch (e) {}

    var dragging = false, moved = false, sx = 0, sy = 0, ox = 0, oy = 0;
    orb.addEventListener('pointerdown', function (e) {
      dragging = true; moved = false; sx = e.clientX; sy = e.clientY;
      var r = orb.getBoundingClientRect(); ox = r.left; oy = r.top;
      orb.setPointerCapture && orb.setPointerCapture(e.pointerId);
    });
    orb.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      var dx = e.clientX - sx, dy = e.clientY - sy;
      if (Math.abs(dx) > 6 || Math.abs(dy) > 6) moved = true;
      if (moved) {
        var L = Math.min(Math.max(8, ox + dx), window.innerWidth - 64);
        var T = Math.min(Math.max(8, oy + dy), window.innerHeight - 64);
        orb.style.right = 'auto'; orb.style.bottom = 'auto';
        orb.style.left = L + 'px'; orb.style.top = T + 'px';
      }
    });
    orb.addEventListener('pointerup', function (e) {
      if (!dragging) return;
      dragging = false;
      orb.releasePointerCapture && orb.releasePointerCapture(e.pointerId);
      if (moved) {
        var r = orb.getBoundingClientRect();
        try { localStorage.setItem('ai-orb-pos', JSON.stringify({ left: r.left, top: r.top })); } catch (err) {}
      } else {
        openPanel();
      }
    });
  })();

  // ── 点击卡片外部 → 收回悬浮球（关闭按钮已移除，点框外即收起）──
  document.addEventListener('pointerdown', function (e) {
    if (!panelOpen) return;
    if (panel.contains(e.target) || orb.contains(e.target)) return;
    closePanel();
  }, true);

  // ── 思考等级选择框 ──
  (function initReasoning() {
    var sel = document.getElementById('ai-reasoning-select');
    if (!sel) return;
    sel.value = currentReasoning;
    sel.addEventListener('change', function () {
      currentReasoning = sel.value;
      try { localStorage.setItem('ai-reasoning', currentReasoning); } catch (err) {}
    });
  })();

  // ── Drag & drop ──
  panel.addEventListener('dragover', (e) => { e.preventDefault(); panel.style.borderColor = '#262320'; });
  panel.addEventListener('dragleave', () => { panel.style.borderColor = '#ddd5c4'; });

  // ── 抽屉：预设（prompt + 模块滑块）与基础调整 ──
  // 预设 = 一段 prompt + 一组模块滑块。点预设 → /api/parse 解析成原生命令；
  // 本地能算的滑块直接走模板，需要定位人脸/编排的滑块松手后再解析一次。

  /** 一个人像/风景预设。sliders 里 local 的带 build(v) 模板，ai 的只描述。 */
  const PRESETS = [
    {
      id: 'portrait.airy-girl', name: '清透少女', category: 'portrait',
      prompt: '把这张人像修成清透少女感：肤色干净通透、保留一点毛孔，脸颊透出自然血色，'
        + '眼睛提亮有神，眼睛稍微大一点点、鼻子收一点点，整体高调低对比、偏暖白，不要把皮肤磨成塑料。',
      sliders: [
        { id: 'smooth', label: '磨皮', min: 0, max: 100, def: 35, kind: 'local',
          say: function (v) { return '磨皮 ' + v + '%（保留毛孔）'; },
          build: function (v) { return [{ id: 'filter.blur.surfaceBlur', params: { radius: round3(1 + v * 0.29), threshold: Math.round(8 + v * 0.4) } }]; } },
        { id: 'blush', label: '脸红润', min: -100, max: 100, def: 25, kind: 'local',
          say: function (v) { return v > 0 ? '脸颊加 ' + v + '% 血色' : '脸颊减 ' + (-v) + '% 血色'; },
          build: function (v) { return [
            { id: 'image.adjustments.selectiveColor', params: { colors: 'reds', magenta: round3(v * 0.3), black: round3(-v * 0.1) } },
            { id: 'image.adjustments.colorBalance', params: { highlights: [round3(v * 0.15), 0, round3(-v * 0.1)] } },
          ]; } },
        { id: 'eyes-size', label: '眼睛大小', min: -30, max: 30, def: 0, kind: 'ai' },
        { id: 'nose-size', label: '鼻子大小', min: -30, max: 30, def: 0, kind: 'ai' },
        { id: 'eyes-light', label: '眼神光', min: 0, max: 100, def: 30, kind: 'ai' },
        { id: 'bright', label: '高调', min: -100, max: 100, def: 20, kind: 'local',
          say: function (v) { return '整体提亮 ' + v + '%'; },
          build: function (v) { return [{ id: 'image.adjustments.exposure', params: { exposure: round3(v * 0.01) } }]; } },
        { id: 'contrast', label: '对比', min: -50, max: 100, def: -10, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.brightnessContrast', params: { contrast: Math.round(v) } }]; } },
      ],
    },
    {
      id: 'portrait.cream-skin', name: '奶油肌', category: 'portrait',
      prompt: '把皮肤修成奶油肌：细腻均匀、几乎看不到斑点，光从正面来、阴影很浅，'
        + '整体偏暖、低对比，像棚拍柔光，保留一点皮肤纹理。',
      sliders: [
        { id: 'smooth', label: '磨皮', min: 0, max: 100, def: 55, kind: 'local',
          say: function (v) { return '磨皮 ' + v + '%'; },
          build: function (v) { return [{ id: 'filter.blur.surfaceBlur', params: { radius: round3(1 + v * 0.35), threshold: Math.round(12 + v * 0.5) } }]; } },
        { id: 'spots', label: '斑点淡化', min: 0, max: 100, def: 40, kind: 'ai' },
        { id: 'warm', label: '暖度', min: -50, max: 50, def: 15, kind: 'local',
          say: function (v) { return v >= 0 ? '暖 ' + v : '冷 ' + (-v); },
          build: function (v) { return v >= 0
            ? [{ id: 'image.adjustments.photoFilter', params: { filter: 'warming85', density: round3(v * 0.6) } }]
            : [{ id: 'image.adjustments.photoFilter', params: { filter: 'cooling80', density: round3(-v * 0.6) } }]; } },
        { id: 'contrast', label: '对比', min: -50, max: 50, def: -15, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.brightnessContrast', params: { contrast: Math.round(v) } }]; } },
        { id: 'bright', label: '亮度', min: -50, max: 50, def: 10, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.exposure', params: { exposure: round3(v * 0.012) } }]; } },
      ],
    },
    {
      id: 'portrait.hk-film', name: '港风胶片', category: 'portrait',
      prompt: '修成 90 年代港风胶片：阴影偏青绿、肤色偏橙、整体低饱和但通透，加一点颗粒和暗角，对比稍高。',
      sliders: [
        { id: 'teal', label: '青绿阴影', min: -30, max: 30, def: 12, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.colorBalance', params: { shadows: [round3(-v * 0.5), round3(v * 0.5), round3(v * 0.8)] } }]; } },
        { id: 'skin', label: '肤色暖度', min: -30, max: 30, def: 15, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.selectiveColor', params: { colors: 'reds', magenta: round3(v * 0.4), yellow: round3(-v * 0.2) } }]; } },
        { id: 'sat', label: '饱和度', min: -60, max: 60, def: -15, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.vibrance', params: { saturation: Math.round(v) } }]; } },
        { id: 'grain', label: '颗粒', min: 0, max: 100, def: 25, kind: 'local',
          build: function (v) { return [{ id: 'filter.gallery.grain', params: { intensity: Math.round(v), contrast: 50 } }]; } },
        { id: 'contrast', label: '对比', min: -50, max: 50, def: 12, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.brightnessContrast', params: { contrast: Math.round(v) } }]; } },
      ],
    },
    {
      id: 'portrait.jp-cool', name: '日系清凉', category: 'portrait',
      prompt: '日系清凉感：高调、低饱和、阴影发青，天空更蓝，肤色白净不发黄。',
      sliders: [
        { id: 'bright', label: '高调', min: -100, max: 100, def: 25, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.exposure', params: { exposure: round3(v * 0.01) } }]; } },
        { id: 'sat', label: '饱和度', min: -60, max: 60, def: -12, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.vibrance', params: { saturation: Math.round(v) } }]; } },
        { id: 'cool', label: '冷调', min: -30, max: 30, def: 10, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.photoFilter', params: { filter: 'cooling80', density: round3(v * 0.8) } }]; } },
        { id: 'blue', label: '蓝', min: -30, max: 30, def: 8, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.colorBalance', params: { highlights: [0, 0, round3(v * 0.6)] } }]; } },
      ],
    },
    {
      id: 'portrait.bw', name: '黑白肖像', category: 'portrait',
      prompt: '面部黑白肖像：高反差，皮肤干净，眼睛和嘴唇提亮，背景压暗。',
      sliders: [
        { id: 'contrast', label: '反差', min: -50, max: 100, def: 30, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.brightnessContrast', params: { contrast: Math.round(v) } }]; } },
        { id: 'smooth', label: '磨皮', min: 0, max: 100, def: 30, kind: 'local',
          build: function (v) { return [{ id: 'filter.blur.surfaceBlur', params: { radius: round3(1 + v * 0.3), threshold: Math.round(10 + v * 0.4) } }]; } },
        { id: 'eyes', label: '眼睛提亮', min: 0, max: 100, def: 45, kind: 'ai' },
        { id: 'red', label: '红滤镜', min: -50, max: 50, def: 20, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.blackWhite', params: {
            reds: Math.round(40 + v * 2), yellows: 60, greens: 40, cyans: 60, blues: 20, magentas: 80 } }]; } },
      ],
    },
    {
      id: 'portrait.id-photo', name: '证件照', category: 'portrait',
      prompt: '证件照处理：正面均匀光、背景提白、去油光、肤色均匀，轻微磨皮，不要风格化。',
      sliders: [
        { id: 'bg', label: '背景提白', min: 0, max: 100, def: 60, kind: 'ai' },
        { id: 'smooth', label: '磨皮', min: 0, max: 100, def: 25, kind: 'local',
          build: function (v) { return [{ id: 'filter.blur.surfaceBlur', params: { radius: round3(1 + v * 0.25), threshold: Math.round(8 + v * 0.3) } }]; } },
        { id: 'shine', label: '油光压制', min: 0, max: 100, def: 35, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.selectiveColor', params: { colors: 'whites', yellow: round3(-v * 0.3), magenta: round3(-v * 0.2) } }]; } },
        { id: 'bright', label: '亮度', min: -30, max: 30, def: 0, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.exposure', params: { exposure: round3(v * 0.012) } }]; } },
      ],
    },
    {
      id: 'landscape.clear', name: '通透风光', category: 'landscape',
      prompt: '把这张风光修得通透：阴影提亮但别发灰，高光收回来，黑场压实，颜色饱和但自然，细节锐一点。',
      sliders: [
        { id: 'shadows', label: '阴影提亮', min: 0, max: 100, def: 35, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.shadowsHighlights', params: { shadowAmount: Math.round(v) } }]; } },
        { id: 'highlights', label: '高光回收', min: 0, max: 100, def: 30, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.shadowsHighlights', params: { highlightAmount: Math.round(v) } }]; } },
        { id: 'black', label: '黑场', min: 0, max: 40, def: 10, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.levels', params: { inBlack: Math.round(v) } }]; } },
        { id: 'clear', label: '通透', min: -100, max: 100, def: 18, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.vibrance', params: { vibrance: Math.round(v) } }]; } },
        { id: 'sharp', label: '锐度', min: 0, max: 100, def: 30, kind: 'local',
          build: function (v) { return [{ id: 'filter.sharpen.unsharpMask', params: { amount: Math.round(50 + v * 3), radius: 1, threshold: 0 } }]; } },
      ],
    },
    {
      id: 'landscape.golden', name: '日落金调', category: 'landscape',
      prompt: '修成日落金调：整体偏暖，高光带金橙，阴影压成偏冷的蓝紫，饱和稍高，对比中等。',
      sliders: [
        { id: 'warm', label: '暖度', min: 0, max: 100, def: 30, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.photoFilter', params: { filter: 'warming85', density: Math.round(v) } }]; } },
        { id: 'gold', label: '金光', min: 0, max: 100, def: 25, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.colorBalance', params: { highlights: [round3(v * 0.4), 0, round3(-v * 0.3)] } }]; } },
        { id: 'shadowBlue', label: '阴影蓝', min: -50, max: 50, def: 15, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.colorBalance', params: { shadows: [0, 0, round3(v * 0.5)] } }]; } },
        { id: 'sat', label: '饱和', min: -50, max: 50, def: 10, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.vibrance', params: { saturation: Math.round(v) } }]; } },
        { id: 'contrast', label: '对比', min: -50, max: 50, def: 8, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.brightnessContrast', params: { contrast: Math.round(v) } }]; } },
      ],
    },
    {
      id: 'landscape.alpine', name: '雪山冷调', category: 'landscape',
      prompt: '雪山冷调：整体偏冷偏蓝，雪面要白不能发灰，高光收住，对比拉开，细节锐利。',
      sliders: [
        { id: 'cool', label: '冷度', min: 0, max: 100, def: 25, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.photoFilter', params: { filter: 'cooling80', density: Math.round(v) } }]; } },
        { id: 'snow', label: '雪白', min: 0, max: 100, def: 20, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.levels', params: { inWhite: Math.round(255 - v * 0.4) } }]; } },
        { id: 'contrast', label: '对比', min: -50, max: 80, def: 20, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.brightnessContrast', params: { contrast: Math.round(v) } }]; } },
        { id: 'sharp', label: '锐度', min: 0, max: 100, def: 35, kind: 'local',
          build: function (v) { return [{ id: 'filter.sharpen.unsharpMask', params: { amount: Math.round(50 + v * 3), radius: 1, threshold: 0 } }]; } },
        { id: 'denoise', label: '降噪', min: 0, max: 10, def: 4, kind: 'local',
          build: function (v) { return [{ id: 'filter.noise.reduceNoise', params: { strength: round3(v), preserveDetails: 60 } }]; } },
      ],
    },
    {
      id: 'landscape.forest', name: '森林绿意', category: 'landscape',
      prompt: '森林绿意：绿色更浓更透，黄绿分开不脏，阴影提亮，整体通透。',
      sliders: [
        { id: 'greenSat', label: '绿色饱和', min: -100, max: 100, def: 20, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.hueSaturation', params: { greens: { saturation: Math.round(v) } } }]; } },
        { id: 'greenHue', label: '绿色色相', min: -30, max: 30, def: -6, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.hueSaturation', params: { greens: { hue: Math.round(v) } } }]; } },
        { id: 'shadows', label: '阴影提亮', min: 0, max: 100, def: 25, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.shadowsHighlights', params: { shadowAmount: Math.round(v) } }]; } },
        { id: 'clear', label: '通透', min: -100, max: 100, def: 15, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.vibrance', params: { vibrance: Math.round(v) } }]; } },
      ],
    },
    {
      id: 'landscape.coast', name: '海蓝清透', category: 'landscape',
      prompt: '海景清透：天空和海面偏青蓝，白云有层次，高光压住，整体明快。',
      sliders: [
        { id: 'sky', label: '天空青蓝', min: -50, max: 50, def: 18, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.colorBalance', params: { highlights: [0, 0, round3(v * 0.6)] } }]; } },
        { id: 'seaSat', label: '海面饱和', min: -50, max: 50, def: 12, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.vibrance', params: { saturation: Math.round(v) } }]; } },
        { id: 'highlights', label: '高光', min: 0, max: 100, def: 25, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.shadowsHighlights', params: { highlightAmount: Math.round(v) } }]; } },
        { id: 'bright', label: '亮度', min: -50, max: 50, def: 5, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.exposure', params: { exposure: round3(v * 0.012) } }]; } },
      ],
    },
    {
      id: 'landscape.mono', name: '黑白风光', category: 'landscape',
      prompt: '风光黑白：高反差，云层有层次，暗部不死黑，颗粒轻。',
      sliders: [
        { id: 'contrast', label: '反差', min: -50, max: 100, def: 30, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.brightnessContrast', params: { contrast: Math.round(v) } }]; } },
        { id: 'red', label: '红滤镜', min: -50, max: 50, def: 20, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.blackWhite', params: {
            reds: Math.round(40 + v * 2), yellows: 60, greens: 40, cyans: 60, blues: 20, magentas: 80 } }]; } },
        { id: 'grain', label: '颗粒', min: 0, max: 100, def: 20, kind: 'local',
          build: function (v) { return [{ id: 'filter.gallery.grain', params: { intensity: Math.round(v), contrast: 50 } }]; } },
        { id: 'black', label: '黑场', min: 0, max: 40, def: 8, kind: 'local',
          build: function (v) { return [{ id: 'image.adjustments.levels', params: { inBlack: Math.round(v) } }]; } },
      ],
    },
  ];

  // 基础调整：脱离预设，单独作用于当前图
  const BASIC_SLIDERS = [
    { id: 'exposure', label: '曝光', min: -2, max: 2, step: 0.05, build: function (v) {
      return [{ id: 'image.adjustments.exposure', params: { exposure: round3(v) } }];
    } },
    { id: 'brightness', label: '亮度', min: -150, max: 150, step: 1, build: function (v) {
      return [{ id: 'image.adjustments.brightnessContrast', params: { brightness: Math.round(v) } }];
    } },
    { id: 'contrast', label: '对比度', min: -50, max: 100, step: 1, build: function (v) {
      return [{ id: 'image.adjustments.brightnessContrast', params: { contrast: Math.round(v) } }];
    } },
    { id: 'saturation', label: '饱和度', min: -100, max: 100, step: 1, build: function (v) {
      return [{ id: 'image.adjustments.vibrance', params: { saturation: Math.round(v) } }];
    } },
    { id: 'warmth', label: '色温', min: -100, max: 100, step: 1, build: function (v) {
      return v >= 0
        ? [{ id: 'image.adjustments.photoFilter', params: { filter: 'warming85', density: round3(v) } }]
        : [{ id: 'image.adjustments.photoFilter', params: { filter: 'cooling80', density: round3(-v) } }];
    } },
  ];

  const CACHE_KEY = 'ai.preset.cache.v1';
  const CACHE_MAX = 40;

  const presetState = {
    id: null,
    category: 'portrait',
    values: {},
    base: [],        // AI 返回的命令（整段 prompt 的结果）
    steps: 0,        // 本组写入的撤销步数
    busy: false,
  };
  const sliderState = Object.create(null);   // 基础调整：滑块 id → 已写入步数
  let replaySeq = 0;                         // 重放序号：并发的滑块改动只让最后一发生效

  function round3(v) { return Math.round(v * 1000) / 1000; }

  function presetById(id) {
    for (let i = 0; i < PRESETS.length; i++) if (PRESETS[i].id === id) return PRESETS[i];
    return null;
  }

  function defaultValues(preset) {
    const out = {};
    preset.sliders.forEach(function (s) { out[s.id] = s.def; });
    return out;
  }

  /** 拼 prompt：预设正文 + 改动过/非 0 的滑块措辞 */
  function buildPrompt(preset, values) {
    const parts = [preset.prompt];
    preset.sliders.forEach(function (s) {
      const v = values[s.id];
      if (v === undefined || v === null) return;
      if (v === s.def) return;
      if (s.kind === 'ai' && !v) return;
      if (typeof s.say === 'function') parts.push(s.say(v));
      else if (v) parts.push(s.label + ' ' + v);
    });
    return parts.join('；') + '。';
  }

  /** 本地能算的命令：把所有 local 滑块按当前值展开 */
  function localCommands(preset, values) {
    let out = [];
    preset.sliders.forEach(function (s) {
      if (s.kind !== 'local' || typeof s.build !== 'function') return;
      const v = values[s.id];
      if (!v) return;                       // 0 = 不提交
      if (v === 0) return;
      out = out.concat(s.build(v));
    });
    return out;
  }

  function cacheKey(preset, values) {
    const ai = {};
    preset.sliders.forEach(function (s) { if (s.kind === 'ai') ai[s.id] = values[s.id]; });
    return preset.id + '|' + JSON.stringify(ai);
  }

  function readCache(key) {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      const map = raw ? JSON.parse(raw) : {};
      const hit = map[key];
      return Array.isArray(hit) ? hit : null;
    } catch (e) { return null; }
  }

  function writeCache(key, commands) {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      const map = raw ? JSON.parse(raw) : {};
      map[key] = commands;
      const keys = Object.keys(map);
      while (keys.length > CACHE_MAX) delete map[keys.shift()];
      localStorage.setItem(CACHE_KEY, JSON.stringify(map));
    } catch (e) { /* 隐私模式写不了就算了 */ }
  }

  /** 当前编辑器能不能接命令 */
  function canApply() {
    if (editorType === 'lightcraft') return hasLightCraft();
    if (editorType === 'photocraft') return hasPhotoCraftAIBridge() && !!(window.has_session && window.has_session());
    return false;
  }

  function applyHint() {
    return editorType === 'lightcraft' ? '先在 LightCraft 里打开一张照片' : '先在 PhotoCraft 里打开一张照片';
  }

  /** 把一句 prompt 交给后端解析成原生命令 */
  async function requestParse(message) {
    await baseReady;
    const payload = { message: message, tool: currentTool, reasoning: currentReasoning };
    if (currentTool === 'cadcraft') {
      const cc = await ensureCadCommands(); if (cc) payload.commands = cc;
      const cdt = cadDocStateText(await ensureCadDocState()); if (cdt) payload.docStateText = cdt;
    }
    const shot = grabWorkCanvas(1024);
    if (shot) {
      payload.imageBase64 = shot.dataUrl;
      payload.docSize = { w: shot.width, h: shot.height };
    }
    const snap = await inspectDocumentState();
    if (snap) {
      payload.docState = snap;
      const desc = describeState(snap);
      if (desc) payload.docStateText = desc;
    }
    const res = await fetch(API_BASE + '/api/parse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': API_KEY },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    return Array.isArray(data.commands) ? data.commands : [];
  }

  /** 撤回本组件上一组命令（按 presetState.steps） */
  async function undoPresetGroup() {
    const steps = presetState.steps || 0;
    presetState.steps = 0;
    if (!steps) return;
    if (editorType === 'lightcraft') {
      if (hasLightCraft()) {
        lightcraftUndo.__steps = steps;      // 让 LightCraft 按本次组内步数撤
        await undoLightCraft();
      }
    } else {
      await undoPhotoCraftSteps(steps, 80);  // 组内撤销要快，别拖着滑块
      photocraftUndo.__steps = Math.max(0, (photocraftUndo.__steps || 0) - steps);
    }
  }

  /** 提交一组命令，返回实际提交条数 */
  async function commitCommands(cmds) {
    if (!cmds || !cmds.length) return 0;
    if (editorType === 'lightcraft') {
      const before = lightcraftUndo.__steps || 0;
      const ok = await executeLightCraftCommands(cmds);
      if (!ok) return 0;
      return Math.max(1, (lightcraftUndo.__steps || 0) - before);
    }
    await executePhotoCraftCommands(cmds);
    return lastPCApply.applied;
  }

  function setBusy(on) {
    presetState.busy = !!on;
    const panel = document.getElementById('ai-modules');
    if (panel) panel.classList.toggle('busy', !!on);
  }

  /** 用「AI 基础命令 + 本地模板」重放当前预设 */
  async function replayPreset() {
    const preset = presetById(presetState.id);
    if (!preset) return;
    if (!canApply()) { addMsg('system', '⚠️ ' + applyHint()); return; }
    const seq = ++replaySeq;
    const idAtStart = presetState.id;
    await undoPresetGroup();
    if (seq !== replaySeq || presetState.id !== idAtStart) return;   // 期间又有改动/换预设，这一发作废
    const cmds = presetState.base.concat(localCommands(preset, presetState.values));
    presetState.steps = await commitCommands(cmds);
    if (!presetState.steps) addMsg('system', '⚠️ 「' + preset.name + '」没生效，引擎没接命令');
  }

  async function refreshFromAI(preset) {
    const prompt = buildPrompt(preset, presetState.values);
    const key = cacheKey(preset, presetState.values);
    const cached = readCache(key);
    if (cached) { presetState.base = cached; return; }

    const idAtStart = presetState.id;
    setBusy(true);
    try {
      const cmds = await requestParse(prompt);
      if (presetState.id !== idAtStart) return;   // 期间换了预设，丢掉这次结果
      presetState.base = cmds;
      writeCache(key, cmds);
    } catch (e) {
      console.warn('[AI Widget] 预设解析失败:', e && e.message);
      presetState.base = [];
      addMsg('system', '⚠️ AI 没返回命令，先用本地模板');
    } finally {
      setBusy(false);
    }
  }

  async function selectPreset(preset) {
    if (presetState.id === preset.id) { await cancelPreset(); return; }
    if (!canApply()) { addMsg('system', '⚠️ ' + applyHint()); return; }

    await undoPresetGroup();
    presetState.id = preset.id;
    presetState.values = defaultValues(preset);
    presetState.base = [];
    markPreset(preset.id);
    renderModules();
    addMsg('system', '🎨 正在生成「' + preset.name + '」…');
    await refreshFromAI(preset);
    if (presetState.id !== preset.id) return;
    await replayPreset();
    markPreset(preset.id, presetState.steps ? null : 'failed');
    if (presetState.steps) {
      addMsg('system', '🎨 已套用「' + preset.name + '」· 拖动下方滑块可再调');
    }
  }

  async function cancelPreset() {
    const preset = presetById(presetState.id);
    await undoPresetGroup();
    presetState.id = null;
    presetState.base = [];
    markPreset(null);
    renderModules();
    if (preset) addMsg('system', '↺ 已取消「' + preset.name + '」');
  }

  function markPreset(id, flag) {
    const grid = document.getElementById('ai-preset-grid');
    if (!grid) return;
    grid.querySelectorAll('.ai-preset').forEach(function (card) {
      const on = !!id && card.dataset.preset === id;
      card.classList.toggle('on', on);
      card.classList.toggle('is-failed', on && flag === 'failed');
    });
  }

  /** 当前画布缩略图（跨域污染时返回 null） */
  function canvasThumbURL() {
    try {
      const cv = document.getElementById(editorType === 'lightcraft' ? 'lightcraft_canvas'
        : editorType === 'photocraft' ? 'photocraft_canvas' : '')
        || document.querySelector('canvas');
      if (!cv || !cv.width || !cv.height) return null;
      const w = 160;
      const h = Math.max(1, Math.round(cv.height * w / cv.width));
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(cv, 0, 0, w, h);
      return c.toDataURL('image/jpeg', 0.7);
    } catch (e) { return null; }
  }

  function paintPresetThumbs() {
    const url = canvasThumbURL();
    if (!url) return;
    document.querySelectorAll('#ai-preset-grid .ai-preset .thumb').forEach(function (t) {
      t.style.backgroundImage = 'url(' + url + ')';
      t.style.backgroundSize = 'cover';
      t.style.backgroundPosition = 'center';
      t.classList.add('approx');
    });
  }

  function presetCard(preset) {
    const card = document.createElement('div');
    card.className = 'ai-preset';
    card.dataset.preset = preset.id;
    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    const nm = document.createElement('div');
    nm.className = 'nm';
    nm.textContent = preset.name;
    card.appendChild(thumb);
    card.appendChild(nm);
    card.addEventListener('click', function () { selectPreset(preset); });
    return card;
  }

  function renderPresetGrid() {
    const grid = document.getElementById('ai-preset-grid');
    if (!grid) return;
    grid.innerHTML = '';
    PRESETS.filter(function (p) { return p.category === presetState.category; })
      .forEach(function (p) { grid.appendChild(presetCard(p)); });
    paintPresetThumbs();
    if (presetState.id) markPreset(presetState.id);
  }

  /** 选中预设后，在卡片下方列出它的模块滑块 */
  function renderModules() {
    const panel = document.getElementById('ai-modules');
    if (!panel) return;
    panel.innerHTML = '';
    const preset = presetById(presetState.id);
    if (!preset) { panel.hidden = true; return; }
    panel.hidden = false;

    const head = document.createElement('div');
    head.className = 'ai-mod-head';
    head.innerHTML = '<span>' + escapeHtml(preset.name) + ' · 调整</span>'
      + '<button type="button" class="ai-mod-cancel">取消</button>';
    head.querySelector('.ai-mod-cancel').addEventListener('click', cancelPreset);
    panel.appendChild(head);

    preset.sliders.forEach(function (spec) {
      const row = document.createElement('div');
      row.className = 'ai-mod' + (spec.kind === 'ai' ? ' is-ai' : '');
      row.innerHTML = '<div class="row"><span class="name">' + spec.label
        + '</span><span class="val">' + fmtVal(spec, presetState.values[spec.id]) + '</span></div>'
        + '<input type="range" min="' + spec.min + '" max="' + spec.max + '" step="' + (spec.step || 1) + '" value="'
        + presetState.values[spec.id] + '">';
      const input = row.querySelector('input');
      const out = row.querySelector('.val');
      let timer = null;

      input.addEventListener('input', function () {
        const v = Number(input.value);
        presetState.values[spec.id] = v;
        out.textContent = fmtVal(spec, v);
      });

      input.addEventListener('change', function () {
        const v = Number(input.value);
        presetState.values[spec.id] = v;
        out.textContent = fmtVal(spec, v);
        if (timer) clearTimeout(timer);
        if (spec.kind === 'ai') {
          // 需要人脸定位/编排：松手后重新解析一次
          timer = setTimeout(async function () {
            if (!canApply()) { addMsg('system', '⚠️ ' + applyHint()); return; }
            addMsg('system', '🎨 正在按「' + spec.label + '」重新生成…');
            await refreshFromAI(preset);
            if (presetState.id !== preset.id) return;
            await replayPreset();
            markPreset(preset.id, presetState.steps ? null : 'failed');
          }, 400);
        } else {
          timer = setTimeout(function () { replayPreset(); }, 120);
        }
      });

      panel.appendChild(row);
    });
  }

  function fmtVal(spec, v) {
    const step = spec.step || 1;
    const txt = step < 1 ? Number(v).toFixed(2) : String(Math.round(v));
    return (v > 0 ? '+' : '') + txt;
  }

  function buildBasicSliders(wrap) {
    BASIC_SLIDERS.forEach(function (spec) {
      const row = document.createElement('div');
      row.className = 'ai-slider';
      row.innerHTML = '<div class="row"><span class="name">' + spec.label + '</span><span class="val">0</span></div>'
        + '<input type="range" min="' + spec.min + '" max="' + spec.max + '" step="' + spec.step + '" value="0">';
      const input = row.querySelector('input');
      const out = row.querySelector('.val');

      input.addEventListener('input', function () {
        const v = Number(input.value);
        out.textContent = (v > 0 ? '+' : '') + (spec.step < 1 ? v.toFixed(2) : String(Math.round(v)));
      });

      input.addEventListener('change', async function () {
        const v = Number(input.value);
        if (!canApply()) { addMsg('system', '⚠️ ' + applyHint()); return; }
        const prev = sliderState[spec.id] || 0;
        if (prev) {
          if (editorType === 'lightcraft') {
            await undoLightCraft();
          } else {
            await undoPhotoCraftSteps(prev);
            photocraftUndo.__steps = Math.max(0, (photocraftUndo.__steps || 0) - prev);
          }
          sliderState[spec.id] = 0;
        }
        if (v === 0) return;
        const applied = await commitCommands(spec.build(v));
        sliderState[spec.id] = applied;
        if (!applied) addMsg('system', '⚠️ 「' + spec.label + '」没生效');
      });

      wrap.appendChild(row);
    });
  }

  /* ── 姿势（实验）：背景不变，只换人的姿势 ── */
  const POSE_LS_ADMIN = 'ai.pose.admin';
  const poseState = {
    mode: 'full', catalog: null, group: 'full', poseId: null, angle: '正面',
    taskId: null, timer: null, srcDataUrl: '', resultUrl: '', started: false,
  };

  function poseAdminKey() {
    try { return localStorage.getItem(POSE_LS_ADMIN) || ''; } catch (e) { return ''; }
  }
  function poseSetAdmin(k) {
    try { k ? localStorage.setItem(POSE_LS_ADMIN, k) : localStorage.removeItem(POSE_LS_ADMIN); } catch (e) { /* 隐私模式 */ }
  }

  function poseHeaders() {
    const h = { 'Content-Type': 'application/json', 'X-API-Key': API_KEY };
    const k = poseAdminKey();
    if (k) h['X-Admin-Key'] = k;
    return h;
  }

  async function poseFetch(p, opts) {
    await baseReady;
    const res = await fetch(API_BASE + '/api/pose' + p, opts);
    const txt = await res.text();
    let data = null;
    try { data = txt ? JSON.parse(txt) : null; } catch (e) { /* 非 JSON */ }
    if (!res.ok) throw new Error((data && (data.message || data.error)) || ('HTTP ' + res.status));
    return data;
  }

  function posePane(n) {
    document.querySelectorAll('.ai-pose-pane').forEach(function (p) {
      p.hidden = p.dataset.pane !== String(n);
    });
    document.querySelectorAll('.ai-pose-steps span').forEach(function (s) {
      s.classList.toggle('on', Number(s.dataset.step) <= n);
    });
  }

  const POSE_REASON = {
    no_person: '画面里没找到人', no_face: '没认出脸', multiple_people: '画面里不止一个人',
    not_full_body: '只拍到了半身', too_small: '照片太小', policy: '平台审核没过',
    pose_not_allowed: '这个姿势需要管理员模式', pose_not_found: '这个姿势不在了',
    no_sensenova_key: '服务器没配生图密钥',
  };

  async function poseCheck() {
    const box = document.getElementById('ai-pose-checks');
    const nextBtn = document.getElementById('ai-pose-next');
    if (!box || !nextBtn) return;
    nextBtn.disabled = true;
    box.innerHTML = '<li>正在检查这张照片…</li>';

    const shot = grabWorkCanvas(1600);
    if (!shot) {
      document.getElementById('ai-pose-photo').style.backgroundImage = '';
      box.innerHTML = '<li class="bad">先在编辑器里打开一张照片</li>';
      return;
    }
    poseState.srcDataUrl = shot.dataUrl;
    document.getElementById('ai-pose-photo').style.backgroundImage = 'url(' + shot.dataUrl + ')';

    try {
      const r = await poseFetch('/check', {
        method: 'POST', headers: poseHeaders(),
        body: JSON.stringify({ imageBase64: shot.dataUrl, mode: poseState.mode }),
      });
      if (r.ok) {
        const li = ['<li>✓ 检测到 ' + r.people + ' 个人</li>'];
        li.push('<li>' + (r.ratio >= 0.45 ? '✓ 全身构图' : '· 半身构图') + '（人物占画面 ' + Math.round(r.ratio * 100) + '%）</li>');
        li.push('<li>✓ 能认出脸</li>');
        if (poseState.mode === 'full' && r.ratio < 0.45) li.push('<li class="bad">· 选「全身」需要拍到脚，建议切半身</li>');
        box.innerHTML = li.join('');
        nextBtn.disabled = false;
      } else {
        box.innerHTML = '<li class="bad">✕ ' + escapeHtml(r.message || POSE_REASON[r.reason] || '这张照片不能用') + '</li>';
      }
    } catch (e) {
      box.innerHTML = '<li class="bad">✕ 检查失败：' + escapeHtml(e.message) + '</li>';
    }
  }

  async function poseLoadCatalog() {
    const groupsEl = document.getElementById('ai-pose-groups');
    if (!groupsEl) return;
    if (!poseState.catalog) {
      groupsEl.innerHTML = '<button disabled>载入中…</button>';
      try {
        poseState.catalog = await poseFetch('/catalog', { headers: poseHeaders() });
      } catch (e) {
        groupsEl.innerHTML = '';
        addMsg('system', '⚠️ 姿势库没载入：' + e.message);
        return;
      }
    }
    const groups = poseState.catalog.groups || [];
    if (!groups.some(function (g) { return g.key === poseState.group; })) {
      poseState.group = groups.length ? groups[0].key : 'full';
    }
    groupsEl.innerHTML = '';
    groups.forEach(function (g) {
      const b = document.createElement('button');
      b.dataset.group = g.key;
      b.className = g.key === poseState.group ? 'on' : '';
      b.innerHTML = escapeHtml(g.name) + (g.admin ? '<i class="adm">管理</i>' : '');
      b.addEventListener('click', function () {
        poseState.group = g.key;
        poseState.poseId = null;
        groupsEl.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
        poseFillFilters();
        poseRenderGrid();
        poseUpdateBar();
      });
      groupsEl.appendChild(b);
    });
    poseFillFilters();
    poseRenderGrid();
  }

  function poseCurrentGroup() {
    const gs = (poseState.catalog && poseState.catalog.groups) || [];
    for (let i = 0; i < gs.length; i++) if (gs[i].key === poseState.group) return gs[i];
    return gs[0] || null;
  }

  function poseFillFilters() {
    const g = poseCurrentGroup();
    const catSel = document.getElementById('ai-pose-cat');
    const angSel = document.getElementById('ai-pose-angle');
    if (!g || !catSel || !angSel) return;

    const cats = [];
    const angs = [];
    (g.poses || []).forEach(function (p) {
      if (cats.indexOf(p.category) < 0) cats.push(p.category);
      p.angles.forEach(function (a) { if (angs.indexOf(a.angle) < 0) angs.push(a.angle); });
    });
    catSel.innerHTML = '<option value="">全部分类</option>' + cats.map(function (c) {
      return '<option value="' + escapeHtml(c) + '">' + escapeHtml(c) + '</option>';
    }).join('');
    angSel.innerHTML = angs.map(function (a) {
      return '<option value="' + escapeHtml(a) + '"' + (a === poseState.angle ? ' selected' : '') + '>' + escapeHtml(a) + '</option>';
    }).join('');
    if (angs.indexOf(poseState.angle) < 0 && angs.length) {
      poseState.angle = angs[0];
      angSel.value = angs[0];
    }
  }

  function poseRenderGrid() {
    const grid = document.getElementById('ai-pose-grid');
    const g = poseCurrentGroup();
    if (!grid || !g) return;
    const cat = document.getElementById('ai-pose-cat').value;
    const q = (document.getElementById('ai-pose-search').value || '').trim();

    const items = (g.poses || []).filter(function (p) {
      if (cat && p.category !== cat) return false;
      if (q && (p.name + p.no + p.category).indexOf(q) < 0) return false;
      return true;
    });

    grid.innerHTML = '';
    let shown = 0;
    items.forEach(function (p) {
      const ang = p.angles.filter(function (a) { return a.angle === poseState.angle; })[0] || p.angles[0];
      if (!ang) return;
      shown++;
      if (shown > 90) return;              // 一次最多渲染 90 个，够翻
      const b = document.createElement('button');
      b.className = 'ai-pose-item' + (p.id === poseState.poseId ? ' on' : '');
      b.dataset.pose = p.id;
      b.innerHTML = '<img loading="lazy" src="' + ang.thumb + '" alt=""><span>' + escapeHtml(p.no) + '</span>';
      b.title = p.name + ' · ' + p.category;
      b.addEventListener('click', function () {
        poseState.poseId = p.id;
        grid.querySelectorAll('.ai-pose-item').forEach(function (x) { x.classList.toggle('on', x === b); });
        poseUpdateBar();
      });
      grid.appendChild(b);
    });
    if (!shown) grid.innerHTML = '<div class="ai-pose-empty">这个分类下没有姿势</div>';
  }

  function poseUpdateBar() {
    const picked = document.getElementById('ai-pose-picked');
    const genBtn = document.getElementById('ai-pose-gen');
    if (!picked || !genBtn) return;
    const g = poseCurrentGroup();
    const p = g && (g.poses || []).filter(function (x) { return x.id === poseState.poseId; })[0];
    picked.textContent = p ? ('已选 ' + p.no + ' · ' + p.name) : '还没选姿势';
    genBtn.disabled = !p;
  }

  const POSE_STAGES = [
    ['gate', '检查照片', 10], ['plate', '拆主体与背景', 30],
    ['generate', '生成姿势', 50], ['composite', '合成回原背景', 85],
  ];

  function posePaintProgress(stage, progress, status, error) {
    const box = document.getElementById('ai-pose-progress');
    if (!box) return;
    if (status === 'failed') {
      const msg = POSE_REASON[error] || error || '生成失败';
      box.innerHTML = '<div class="row bad">✕ ' + escapeHtml(String(msg)) + '</div>'
        + '<button id="ai-pose-retry">重试</button>';
      const r = document.getElementById('ai-pose-retry');
      if (r) r.addEventListener('click', poseGenerate);
      return;
    }
    const done = status === 'done';
    box.innerHTML = POSE_STAGES.map(function (s) {
      const on = done || s[0] === stage;
      const passed = done || POSE_STAGES.findIndex(function (x) { return x[0] === stage; }) > POSE_STAGES.findIndex(function (x) { return x[0] === s[0]; });
      return '<div class="row' + (on ? ' on' : '') + '">'
        + '<span>' + (passed ? '✓ ' : on ? '● ' : '○ ') + s[1] + '</span>'
        + '<span>' + (passed || done ? '完成' : on ? Math.max(5, progress) + '%' : '') + '</span></div>';
    }).join('') + (done ? '<div class="row on">✓ 好了</div>' : '');
  }

  async function poseGenerate() {
    if (!poseState.poseId) return;
    const genBtn = document.getElementById('ai-pose-gen');
    if (genBtn) genBtn.disabled = true;
    poseState.resultUrl = '';
    document.getElementById('ai-pose-result').hidden = true;
    posePane(3);
    posePaintProgress('gate', 0, 'running');
    try {
      const r = await poseFetch('/swap', {
        method: 'POST', headers: poseHeaders(),
        body: JSON.stringify({ imageBase64: poseState.srcDataUrl, poseId: poseState.poseId, mode: poseState.mode }),
      });
      poseState.taskId = r.taskId;
      poseWatch(r.taskId);
    } catch (e) {
      posePaintProgress('gate', 0, 'failed', e.message);
      if (genBtn) genBtn.disabled = false;
    }
  }

  function poseWatch(taskId) {
    if (poseState.timer) clearInterval(poseState.timer);
    const t0 = Date.now();
    poseState.timer = setInterval(async function () {
      try {
        const s = await poseFetch('/swap/' + taskId, { headers: poseHeaders() });
        posePaintProgress(s.stage, s.progress, s.status, s.error);
        if (s.status === 'done') {
          clearInterval(poseState.timer); poseState.timer = null;
          poseShowResult(s.resultPath);
        } else if (s.status === 'failed') {
          clearInterval(poseState.timer); poseState.timer = null;
          const g = document.getElementById('ai-pose-gen'); if (g) g.disabled = false;
        }
      } catch (e) {
        if (Date.now() - t0 > 180000) {
          clearInterval(poseState.timer); poseState.timer = null;
          posePaintProgress('generate', 0, 'failed', '生成超时了，换个姿势再试');
        }
      }
    }, 2500);
  }

  function poseShowResult(path) {
    if (!path) return;
    poseState.resultUrl = location.origin + path;
    document.getElementById('ai-cmp-a').src = poseState.srcDataUrl;
    document.getElementById('ai-cmp-b').src = poseState.resultUrl;
    const dl = document.getElementById('ai-pose-dl');
    dl.href = poseState.resultUrl;
    dl.download = 'pose_' + (poseState.poseId || 'x').replace(/\./g, '_') + '_' + Date.now() + '.jpg';
    const top = document.getElementById('ai-cmp-top');
    const range = document.getElementById('ai-cmp-range');
    const applyClip = function () {
      top.style.clipPath = 'inset(0 ' + (100 - Number(range.value)) + '% 0 0)';
    };
    range.value = 50;
    applyClip();
    range.oninput = applyClip;
    document.getElementById('ai-pose-result').hidden = false;
    addMsg('system', '🧍 姿势照好了，注意手部细节可能要再挑一次');
  }

  function initPose() {
    if (poseState.started) return;
    poseState.started = true;

    document.querySelectorAll('#ai-pose-mode button').forEach(function (b) {
      b.addEventListener('click', function () {
        poseState.mode = b.dataset.mode;
        document.querySelectorAll('#ai-pose-mode button').forEach(function (x) { x.classList.toggle('on', x === b); });
        poseCheck();
      });
    });

    document.getElementById('ai-pose-next').addEventListener('click', async function () {
      posePane(2);
      await poseLoadCatalog();
    });

    document.getElementById('ai-pose-cat').addEventListener('change', poseRenderGrid);
    document.getElementById('ai-pose-angle').addEventListener('change', function (e) {
      poseState.angle = e.target.value;
      poseRenderGrid();
    });
    document.getElementById('ai-pose-search').addEventListener('input', function () {
      if (poseState.searchTimer) clearTimeout(poseState.searchTimer);
      poseState.searchTimer = setTimeout(poseRenderGrid, 160);
    });

    document.getElementById('ai-pose-gen').addEventListener('click', poseGenerate);
    document.getElementById('ai-pose-again').addEventListener('click', poseGenerate);
    document.getElementById('ai-pose-back').addEventListener('click', function () {
      posePane(2);
      poseUpdateBar();
    });

    document.getElementById('ai-pose-admin').addEventListener('click', async function () {
      const cur = poseAdminKey() ? '（已设置，留空则清除）' : '';
      const k = window.prompt('管理员口令' + cur, '');
      if (k === null) return;
      poseSetAdmin(k.trim());
      poseState.catalog = null;
      await poseLoadCatalog();
      addMsg('system', k.trim() ? '🔓 管理员模式已开启' : '🔒 管理员模式已关闭');
    });

    poseCheck();
  }

  function initDrawer() {
    // 输入框自适应高度（单行 → 最多 5 行，超过就内部滚动）
    if (msgInput && msgInput.tagName === 'TEXTAREA') {
      const autoGrow = function () {
        msgInput.style.height = 'auto';
        const h = Math.min(msgInput.scrollHeight, 120);
        msgInput.style.height = h + 'px';
      };
      msgInput.addEventListener('input', autoGrow);
      autoGrow();
    }
  }

  initDrawer();

  // ── Init ──
  // Detect editor on load
  detectEditor();

  connectWS();
})();
