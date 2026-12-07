/* ============================================================
   WISH · 硬件设计审阅台 — 视图渲染层
   数据契约：window.__WISH__ （静态报告） / 未来可换成 /api/* fetch
   ============================================================ */
(function () {
  'use strict';

  var D = (typeof window !== 'undefined' && window.__WISH__) ? window.__WISH__ : {};

  /* ---------- utils ---------- */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function num(n, d) {
    if (n == null || n === '' || isNaN(Number(n))) return '—';
    return Number(n).toFixed(d == null ? 2 : d);
  }
  function cny(n, d) { return '¥' + num(n, d == null ? 2 : d); }
  function pc(n) { return Math.round(Number(n) * 100) + '%'; }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function pick(o, k, dv) { return (o && o[k] != null) ? o[k] : dv; }
  function clamp01(v) { v = Number(v); return isNaN(v) ? 0 : Math.max(0, Math.min(1, v)); }

  var ST_CN = { pass: 'PASS', fail: 'FAIL', warn: 'WARN', info: 'INFO' };
  function stCn(s) { return ST_CN[s] || String(s || '').toUpperCase(); }

  var LAYER_NAME = {
    schema: '格式/结构', erc: '电气规则', sch: '原理图',
    pcb: '布局布线', fab: '制造输出', metrics: '指标达成'
  };
  var STATUS_CN = { review: '审阅中', draft: '草稿', done: '已完成', blocked: '阻塞' };
  var REQ = {
    flashKb: 'Flash KB', tempMinC: '温度下限 °C', budgetCny: '预算 ¥', io: 'IO 数',
    vin: '输入', vout: '输出', ioutMa: '输出 mA', pins: '引脚', mount: '贴装'
  };
  var KVNAME = {
    wMm: '宽', hMm: '高', layers: '层数', thicknessMm: '板厚 mm', copperOz: '铜厚 oz',
    finish: '表面处理', assembly: '贴片', boardMax: '板框上限', mountingHoles: '安装孔',
    count: '数量', diameterMm: '孔径 mm', maxHeightMm: '限高 mm', connectorsOnEdge: '连接器贴边',
    targetCny: '目标成本', quantity: '批量', allowOverBudget: '允许超预算'
  };

  function fmtVal(v) {
    if (typeof v === 'boolean') return v ? '是' : '否';
    if (v && typeof v === 'object') {
      if (v.w != null && v.h != null) return v.w + '×' + v.h;
      return Object.keys(v).map(function (k) { return k + ':' + fmtVal(v[k]); }).join(' ');
    }
    return String(v);
  }
  function kvName(k) { return KVNAME[k] || k; }

  function chip(text, tone, extra) {
    return '<span class="chip ' + (tone || '') + (extra ? ' ' + extra : '') + '">' + esc(text) + '</span>';
  }
  function dot(t) { return '<i class="dot ' + (t || '') + '"></i>'; }

  function gateVerdict(layers) {
    var f = 0, w = 0, p = 0;
    arr(layers).forEach(function (l) {
      if (l.status === 'fail') f++; else if (l.status === 'warn') w++; else p++;
    });
    return { fail: f, warn: w, pass: p, tone: f ? 'fail' : (w ? 'warn' : 'pass') };
  }

  function tolText(t) {
    if (!t) return '—';
    if (t.pct != null) return '±' + t.pct + '%';
    var out = [];
    if (t.min != null) out.push(t.min);
    if (t.max != null) out.push(t.max);
    if (out.length === 2) return out[0] + ' – ' + out[1];
    if (t.max != null) return '≤ ' + t.max;
    if (t.min != null) return '≥ ' + t.min;
    return '—';
  }

  function sect(id, name, meta) {
    return '<div class="sect"><span class="s-id">' + esc(id) + '</span>' +
      '<span class="s-nm">' + esc(name) + '</span><span class="s-ln"></span>' +
      (meta ? '<span class="s-meta">' + esc(meta) + '</span>' : '') + '</div>';
  }

  /* ============================================================
     V1 · 概览
     ============================================================ */
  function overview() {
    var p = D.project || {}, b = p.board || {}, c = p.counts || {};
    var sp = D.spec || {}, bom = D.bom || {};
    var layers = arr((D.verify || {}).layers);
    var gv = gateVerdict(layers);

    var actual = Number(pick(bom, 'actualCny', 0));
    var target = Number(pick(bom, 'targetCny', 0));
    var domain = Math.max(actual, target, 1) * 1.12;
    var fillPct = clamp01(actual / domain) * 100;
    var markPct = clamp01(target / domain) * 100;
    var fillTone = actual > target ? 'fail' : (actual > target * 0.95 ? 'warn' : '');
    var headroom = target - actual;

    var cells = [
      ['板框', (b.wMm != null ? b.wMm + ' × ' + b.hMm : '—'), 'mm'],
      ['层数', pick(b, 'layers', '—'), 'L'],
      ['板厚', pick(b, 'thicknessMm', '—'), 'mm'],
      ['器件', pick(c, 'components', '—'), 'pcs'],
      ['网络', pick(c, 'nets', '—'), 'net'],
      ['功能块', pick(c, 'blocks', '—'), 'blk']
    ].map(function (x) {
      return '<div><div class="sk">' + esc(x[0]) + '</div><div class="sv">' + esc(x[1]) +
        '<span class="su">' + esc(x[2]) + '</span></div></div>';
    }).join('');

    var gateCells = layers.map(function (l) {
      return '<button class="gate s-' + l.status + '" data-goto="verify/' + esc(l.id) + '" title="' +
        esc(l.label + ' · ' + l.summary) + '">' +
        '<span class="g-st">' + stCn(l.status) + '</span>' +
        '<span class="g-id">' + esc(l.id) + '</span>' +
        '<span class="g-lab">' + esc(l.label) + '</span>' +
        '<span class="g-sum">' + esc(l.summary || '') + '</span></button>';
    }).join('');

    /* 待处理项：从全部非 pass 层收集诊断 */
    var attn = [];
    layers.forEach(function (l) {
      if (l.status === 'pass') return;
      arr(l.diagnostics).forEach(function (d) { attn.push({ d: d, l: l }); });
    });
    var attnHtml = attn.length ? attn.slice(0, 5).map(function (a) {
      var sev = a.d.severity === 'error' ? '' : (a.d.severity === 'warning' ? ' warn' : ' info');
      return '<button class="attn-item" data-goto="verify/' + esc(a.l.id) + '">' +
        '<span class="attn-code' + sev + '">' + esc(a.d.code) + '</span>' +
        '<span class="attn-msg">' + esc(a.d.message) + '</span>' +
        '<span class="attn-lay">' + esc(a.l.label || a.l.id) + '</span></button>';
    }).join('') : '<div class="empty">无待处理项 · 全部门禁通过</div>';

    var assumptions = arr(sp.assumptions);

    return '<div class="stack">' +
      '<div class="grid g12">' +
        '<div class="panel tick c7">' +
          '<div class="ph"><span class="ttl">PROJECT</span><span class="ph-sub">工程标识</span>' +
            '<div class="ph-r">' +
              chip(STATUS_CN[p.status] || p.status || '—', p.status === 'review' ? 'warn' : 'info') +
              chip('rev ' + pick(p, 'rev', '—'), '', 'soft') +
            '</div></div>' +
          '<div class="pb">' +
            '<h1 class="proj-name">' + esc(p.name || '未命名工程') + '</h1>' +
            '<div class="proj-id">' + esc(p.id || '') + ' · spec ' + esc(pick(sp, 'version', '—')) + '</div>' +
            '<p class="proj-sum">' + esc(sp.summary || '') + '</p>' +
            '<div class="specgrid">' + cells + '</div>' +
          '</div>' +
        '</div>' +

        '<div class="panel tick c5">' +
          '<div class="ph"><span class="ttl">BOM · COST</span><span class="ph-sub">成本</span>' +
            '<div class="ph-r">' + chip(bom.status === 'pass' ? '在预算内' : (bom.status || '—'),
              bom.status === 'pass' ? 'pass' : 'warn') + '</div></div>' +
          '<div class="pb">' +
            '<div class="cost-hero">' +
              '<span class="cost-cur">¥</span><span class="cost-main">' + num(actual) + '</span>' +
              '<span class="cost-tgt"><div class="ct-k">TARGET</div><div class="ct-v">' + cny(target) + '</div></span>' +
            '</div>' +
            '<div class="bar"><div class="fill ' + fillTone + '" style="width:' + fillPct.toFixed(1) + '%"></div>' +
              '<div class="mark" style="left:' + markPct.toFixed(1) + '%"></div></div>' +
            '<div class="cost-foot">' +
              '<span>余量 <b>' + (headroom >= 0 ? cny(headroom) : '超 ' + cny(-headroom)) + '</b></span>' +
              '<span>占目标 <b>' + (target ? pc(actual / target) : '—') + '</b></span>' +
              '<span>物料 <b>' + pick(bom, 'items', '—') + '</b></span>' +
              '<span>扩展料 <b>' + pick(bom, 'extendedPartCount', '—') + '</b></span>' +
              '<span>SMT <b>' + cny(pick(bom, 'smtFeeCny', 0)) + '</b></span>' +
            '</div>' +
          '</div>' +
        '</div>' +

        '<div class="panel c12">' +
          '<div class="ph"><span class="ttl">GATE</span><span class="ph-sub">门禁总状态</span>' +
            '<div class="ph-r">' +
              chip(gv.fail + ' FAIL', gv.fail ? 'fail' : 'soft') +
              chip(gv.warn + ' WARN', gv.warn ? 'warn' : 'soft') +
              chip(gv.pass + ' PASS', gv.pass ? 'pass' : 'soft') +
            '</div></div>' +
          '<div class="gates">' + gateCells + '</div>' +
        '</div>' +

        '<div class="panel c7">' +
          '<div class="ph"><span class="ttl">ATTENTION</span><span class="ph-sub">待处理诊断</span>' +
            '<div class="ph-r"><span class="ph-sub">' + attn.length + ' 条</span></div></div>' +
          '<div class="attn">' + attnHtml + '</div>' +
        '</div>' +

        '<div class="panel c5">' +
          '<div class="ph"><span class="ttl">ASSUMPTION</span><span class="ph-sub">假设与未决</span>' +
            '<div class="ph-r"><span class="ph-sub">' + assumptions.length + ' + ' + arr(sp.openQuestions).length + '</span></div></div>' +
          '<ul class="list">' +
            assumptions.slice(0, 3).map(function (a, i) {
              return '<li><span class="idx">A' + (i + 1) + '</span><span>' + esc(a) + '</span></li>';
            }).join('') +
            arr(sp.openQuestions).slice(0, 3).map(function (q, i) {
              return '<li><span class="idx">Q' + (i + 1) + '</span><span style="color:var(--warn-t)">' + esc(q) + '</span></li>';
            }).join('') +
            (!assumptions.length && !arr(sp.openQuestions).length ? '<li class="dim">无</li>' : '') +
          '</ul>' +
        '</div>' +
      '</div>' +
      '<div class="foot"><span>generator ' + esc(pick(D.meta || {}, 'generator', '—')) + '</span>' +
        '<span class="sep">/</span><span>seed ' + esc(pick(D.meta || {}, 'seed', '—')) + '</span>' +
        '<span class="sep">/</span><span>' + esc(ts(pick(D.meta || {}, 'generatedAt', ''))) + '</span>' +
        '<span class="sep">/</span><span>数据源 window.__WISH__</span></div>' +
    '</div>';
  }

  function ts(s) {
    if (!s) return '—';
    return String(s).slice(0, 16).replace('T', ' ');
  }

  /* ============================================================
     V2 · Spec
     ============================================================ */
  function specView() {
    var sp = D.spec || {};
    var fns = arr(sp.functions);
    var metrics = arr(sp.metrics);

    var fnHtml = fns.map(function (f) {
      return '<div class="fn' + (f.required === false ? ' opt' : '') + '">' +
        '<div class="freq">' + (f.required === false ? '可选' : '必需') + '</div>' +
        '<div class="fid">' + esc(f.id) + '</div>' +
        '<div class="fname">' + esc(f.name) + '</div>' +
        '<div class="fkind">' + esc(f.blockKind) + '</div></div>';
    }).join('');

    var metricRows = metrics.map(function (m) {
      var assumed = m.assumed === true;
      return '<tr class="' + (assumed ? 'assumed' : '') + '">' +
        '<td><div class="mname">' + esc(m.name) + (assumed ? '<span class="assum">ASSUMED</span>' : '') + '</div>' +
          (m.basis ? '<div class="basis">依据：' + esc(m.basis) + '</div>' : '') + '</td>' +
        '<td><span class="mval">' + esc(m.value) + '</span> <span class="tol">' + esc(m.unit || '') + '</span></td>' +
        '<td><span class="tol">' + esc(tolText(m.tolerance)) + (m.tolerance && m.tolerance.pct == null &&
          (m.tolerance.min != null || m.tolerance.max != null) ? ' ' + esc(m.unit || '') : '') + '</span></td>' +
        '<td>' + chip(m.priority === 'must' ? 'must' : (m.priority || '—'),
          m.priority === 'must' ? 'info' : 'soft') + '</td>' +
        '</tr>';
    }).join('');

    var proc = sp.process || {}, st = sp.structure || {}, cost = sp.cost || {};

    return '<div class="stack">' +
      sect('S1', '功能块', fns.length + ' blocks') +
      '<div class="panel"><div class="fnwrap">' + fnHtml + '</div></div>' +

      '<div class="grid g12">' +
        '<div class="panel c7">' +
          '<div class="ph"><span class="ttl">METRICS</span><span class="ph-sub">指标与容差</span>' +
            '<div class="ph-r">' + chip('spec ' + pick(sp, 'version', '—')) +
            chip(metrics.length + ' 项') + '</div></div>' +
          '<div class="pb flush"><table class="t"><thead><tr>' +
            '<th style="width:40%">指标</th><th style="width:18%">目标值</th>' +
            '<th style="width:24%">容差</th><th>优先级</th>' +
          '</tr></thead><tbody>' + metricRows + '</tbody></table></div>' +
        '</div>' +

        '<div class="c5 stack">' +
          '<div class="panel">' +
            '<div class="ph"><span class="ttl">ASSUMPTION</span><span class="ph-sub">假设清单</span>' +
              '<div class="ph-r"><span class="ph-sub">' + arr(sp.assumptions).length + ' 条</span></div></div>' +
            '<ul class="list">' + (arr(sp.assumptions).map(function (a, i) {
              return '<li><span class="idx">A' + (i + 1) + '</span><span>' + esc(a) + '</span></li>';
            }).join('') || '<li class="dim">无</li>') + '</ul>' +
          '</div>' +
          '<div class="panel">' +
            '<div class="ph"><span class="ttl">OPEN</span><span class="ph-sub">未决问题</span>' +
              '<div class="ph-r">' + chip(arr(sp.openQuestions).length + ' OPEN', 'warn') + '</div></div>' +
            '<ul class="list">' + (arr(sp.openQuestions).map(function (q, i) {
              return '<li><span class="idx">Q' + (i + 1) + '</span><span>' + esc(q) + '</span></li>';
            }).join('') || '<li class="dim">无</li>') + '</ul>' +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="panel">' +
        '<div class="ph"><span class="ttl">CONSTRAINT</span><span class="ph-sub">结构与工艺约束</span></div>' +
        '<div class="grid g12" style="gap:0">' +
          '<div class="c4 pb" style="border-right:1px solid var(--line)">' +
            '<div class="k" style="margin-bottom:8px">process · 工艺</div>' +
            '<dl class="kvlist">' + Object.keys(proc).map(function (k) {
              return '<dt>' + esc(kvName(k)) + '</dt><dd>' + esc(fmtVal(proc[k])) + '</dd>';
            }).join('') + '</dl>' +
          '</div>' +
          '<div class="c4 pb" style="border-right:1px solid var(--line)">' +
            '<div class="k" style="margin-bottom:8px">structure · 结构</div>' +
            '<dl class="kvlist">' + Object.keys(st).map(function (k) {
              var v = st[k];
              if (v && typeof v === 'object' && v.count != null && v.diameterMm != null) {
                return '<dt>' + esc(kvName(k)) + '</dt><dd>' + v.count + ' 个 · Ø' + v.diameterMm + ' mm</dd>';
              }
              return '<dt>' + esc(kvName(k)) + '</dt><dd>' + esc(fmtVal(v)) + '</dd>';
            }).join('') + '</dl>' +
          '</div>' +
          '<div class="c4 pb">' +
            '<div class="k" style="margin-bottom:8px">cost · 成本</div>' +
            '<dl class="kvlist">' + Object.keys(cost).map(function (k) {
              var v = cost[k];
              var val = k.indexOf('Cny') >= 0 ? '¥' + num(v, 0) : fmtVal(v);
              return '<dt>' + esc(kvName(k)) + '</dt><dd>' + esc(val) + '</dd>';
            }).join('') + '</dl>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  /* ============================================================
     V3 · 选型决策台
     ============================================================ */
  var STAGE_CN = { hard: '硬约束', compat: '兼容性', dominated: '帕累托支配' };

  function reqChips(slot) {
    var r = slot.requirement || {};
    return Object.keys(r).map(function (k) {
      return '<span class="chip"><b>' + esc(REQ[k] || k) + '</b>&nbsp;' + esc(r[k]) + '</span>';
    }).join('');
  }

  /* ---- 帕累托散点：内联 SVG 手绘 ---- */
  function scatter(slot) {
    var W = 620, H = 302, PL = 52, PR = 26, PT = 26, PB = 40;
    var iw = W - PL - PR, ih = H - PT - PB;
    var pts = arr(slot.frontier);
    var budget = Number((slot.requirement || {}).budgetCny) || 0;
    var prices = pts.map(function (p) { return Number(p.unitPrice) || 0; });
    var maxP = Math.max.apply(null, prices.concat([budget, 0]));
    var xMax = budget ? Math.max(budget, maxP) * 1.08 : (maxP || 1) * 1.3;
    if (!isFinite(xMax) || xMax <= 0) xMax = 1;

    function sx(v) { return PL + clamp01(Number(v) / xMax) * iw; }
    function sy(m) { return PT + (1 - clamp01(m)) * ih; }

    var o = [];
    o.push('<svg class="plot" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet" role="img" ' +
      'aria-label="' + esc((slot.label || slot.slot) + ' 帕累托前沿：横轴单价，纵轴裕量，气泡为库存') + '">');

    /* 网格 + 刻度 */
    [0, .25, .5, .75, 1].forEach(function (f) {
      var v = xMax * f, x = sx(v);
      o.push('<line x1="' + x.toFixed(1) + '" y1="' + PT + '" x2="' + x.toFixed(1) + '" y2="' + (PT + ih) + '" stroke="#16202b" stroke-width="1"/>');
      o.push('<text x="' + x.toFixed(1) + '" y="' + (PT + ih + 14) + '" fill="#4d5b6a" font-size="9" text-anchor="' +
        (f === 0 ? 'start' : (f === 1 ? 'end' : 'middle')) + '">' + (f === 0 ? '¥0' : '¥' + v.toFixed(2)) + '</text>');
      o.push('<line x1="' + x.toFixed(1) + '" y1="' + (PT + ih) + '" x2="' + x.toFixed(1) + '" y2="' + (PT + ih + 4) + '" stroke="#2b3947" stroke-width="1"/>');
    });
    [0, .25, .5, .75, 1].forEach(function (f) {
      var y = sy(f);
      o.push('<line x1="' + PL + '" y1="' + y.toFixed(1) + '" x2="' + (PL + iw) + '" y2="' + y.toFixed(1) + '" stroke="#16202b" stroke-width="1"/>');
      o.push('<text x="' + (PL - 9) + '" y="' + (y + 3).toFixed(1) + '" fill="#4d5b6a" font-size="9" text-anchor="end">' + Math.round(f * 100) + '%</text>');
      o.push('<line x1="' + (PL - 4) + '" y1="' + y.toFixed(1) + '" x2="' + PL + '" y2="' + y.toFixed(1) + '" stroke="#2b3947" stroke-width="1"/>');
    });

    /* 轴框 */
    o.push('<rect x="' + PL + '" y="' + PT + '" width="' + iw + '" height="' + ih + '" fill="none" stroke="#202c39" stroke-width="1"/>');
    o.push('<text x="' + (PL + iw / 2) + '" y="' + (H - 6) + '" fill="#5c6a79" font-size="9" text-anchor="middle" letter-spacing="1.6">单价 CNY / 颗</text>');
    o.push('<text transform="translate(11,' + (PT + ih / 2) + ') rotate(-90)" fill="#5c6a79" font-size="9" text-anchor="middle" letter-spacing="1.6">裕量</text>');

    /* 预算墙 */
    if (budget > 0 && budget <= xMax) {
      var bx = sx(budget);
      o.push('<line x1="' + bx.toFixed(1) + '" y1="' + (PT - 8) + '" x2="' + bx.toFixed(1) + '" y2="' + (PT + ih) + '" stroke="#7d6229" stroke-width="1" stroke-dasharray="2 3"/>');
      o.push('<text x="' + (bx - 4).toFixed(1) + '" y="' + (PT - 12) + '" fill="#a3864a" font-size="9" text-anchor="end">预算 ' + cny(budget, budget < 10 ? 2 : 0) + '</text>');
    }

    /* 前沿阶梯线 */
    var sorted = pts.slice().sort(function (a, b) { return (a.unitPrice || 0) - (b.unitPrice || 0); });
    if (sorted.length > 1) {
      var d = 'M' + sx(sorted[0].unitPrice).toFixed(1) + ',' + sy(sorted[0].margin).toFixed(1);
      for (var i = 1; i < sorted.length; i++) {
        d += ' H' + sx(sorted[i].unitPrice).toFixed(1) + ' V' + sy(sorted[i].margin).toFixed(1);
      }
      o.push('<path d="' + d + '" fill="none" stroke="#3d5768" stroke-width="1" stroke-dasharray="3 3"/>');
    }

    /* 气泡 */
    var maxStock = Math.max.apply(null, pts.map(function (p) { return Number(p.stock) || 0; }).concat([1]));
    function rad(p) { return 4.5 + 10.5 * Math.sqrt((Number(p.stock) || 0) / maxStock); }
    var drawOrder = pts.slice().sort(function (a, b) {
      return (a.lcsc === slot.chosen ? 1 : 0) - (b.lcsc === slot.chosen ? 1 : 0);
    });

    drawOrder.forEach(function (p) {
      var cx = sx(p.unitPrice), cy = sy(p.margin), r = rad(p);
      var isC = p.lcsc === slot.chosen;
      var zero = !(Number(p.stock) > 0);
      var tip = [
        'lcsc ' + p.lcsc,
        'MPN ' + p.mpn,
        '封装 ' + p.package + ' · ' + p.partClass,
        '单价 ' + cny(p.unitPrice) + ' · 裕量 ' + pc(p.margin),
        '库存 ' + p.stock + ' · 供货风险 ' + pc(p.supplyRisk),
        '面积 ' + p.areaMm2 + ' mm² · 功耗 ' + p.powerMw + ' mW'
      ].join('\n');
      o.push('<g class="pt' + (isC ? ' on' : '') + '"><title>' + esc(tip) + '</title>');
      if (isC) {
        o.push('<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="' + (r + 5).toFixed(1) +
          '" fill="none" stroke="#8fb3c9" stroke-width="1" opacity=".42"/>');
        o.push('<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="' + r.toFixed(1) +
          '" fill="#9fc1d4" stroke="#0c1118" stroke-width="1.5"/>');
      } else if (zero) {
        o.push('<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="' + r.toFixed(1) +
          '" fill="rgba(173,134,60,.10)" stroke="#ad863c" stroke-width="1.2" stroke-dasharray="2.5 2.5"/>');
        o.push('<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="1" fill="#ad863c"/>');
      } else {
        o.push('<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="' + r.toFixed(1) +
          '" fill="rgba(143,179,201,.15)" stroke="rgba(143,179,201,.5)" stroke-width="1"/>');
      }
      o.push('</g>');

      if (!isC) return;
      /* 只给当前选择打标签 */
      var above = (cy - r - 42) > PT + 6;
      var tx = Math.max(PL + 36, Math.min(cx, PL + iw - 36));
      var y1 = above ? (cy - r - 34) : (cy + r + 20);
      var y2 = y1 + 13;
      o.push('<line x1="' + cx.toFixed(1) + '" y1="' + (above ? cy - r - 4 : cy + r + 4).toFixed(1) +
        '" x2="' + cx.toFixed(1) + '" y2="' + (above ? cy - r - 17 : cy + r + 15).toFixed(1) +
        '" stroke="#8fb3c9" stroke-width="1" opacity=".45"/>');
      o.push('<text x="' + tx.toFixed(1) + '" y="' + y1.toFixed(1) + '" fill="#e2e9f0" font-size="10.5" text-anchor="middle" letter-spacing=".5">' + esc(p.lcsc) + '</text>');
      o.push('<text x="' + tx.toFixed(1) + '" y="' + y2.toFixed(1) + '" fill="#7d8c9c" font-size="9" text-anchor="middle">' +
        cny(p.unitPrice) + ' · 裕量 ' + pc(p.margin) + '</text>');
    });

    o.push('</svg>');
    return o.join('');
  }

  function slotCard(slot) {
    var tiers = slot.tiers || {}, keys = Object.keys(tiers);
    var rej = arr(slot.rejected);
    var pts = arr(slot.frontier);

    var tierHtml = keys.map(function (k) {
      var p = tiers[k] || {}, on = p.lcsc === slot.chosen;
      var stock = Number(p.stock) || 0;
      return '<div class="tier' + (on ? ' on' : '') + '">' +
        '<div class="tier-top"><span class="tier-rank">' + esc(k) + '</span>' +
          '<span class="tier-mpn" title="' + esc((p.mpn || '') + ' · ' + (p.package || '')) + '">' + esc(p.mpn || p.lcsc || '—') + '</span>' +
          (on ? '<span class="tier-cur">当前</span>' : '') + '</div>' +
        '<div class="tier-mid"><span class="tier-price">' + cny(p.unitPrice) + '</span>' +
          '<span class="tbar"><i style="width:' + (clamp01(p.margin) * 100).toFixed(0) + '%"></i></span>' +
          '<span class="tier-mar">' + pc(p.margin) + '</span></div>' +
        '<div class="tier-sub"><span>' + esc(p.lcsc || '') + '</span><span>' + esc(p.package || '') + '</span>' +
          '<span class="' + (p.partClass === 'Basic' ? '' : 'o') + '">' + esc(p.partClass || '') + '</span>' +
          '<span' + (stock ? '' : ' class="o"') + '>' + (stock ? '库存 ' + stock : '缺货') + '</span></div>' +
        '</div>';
    }).join('');

    var rejHtml = rej.map(function (r) {
      return '<div class="rej-row">' +
        '<span class="stage ' + esc(r.stage) + '" title="' + esc(STAGE_CN[r.stage] || r.stage) + '">' + esc(r.stage) + '</span>' +
        '<span class="rej-rule" title="' + esc(r.rule) + '">' + esc(r.rule) + '</span>' +
        '<div class="rej-detail"><b>' + esc(r.lcsc) + '</b> · ' + esc(r.detail) + '</div></div>';
    }).join('');

    var chosenPrice = null;
    keys.forEach(function (k) { if (tiers[k] && tiers[k].lcsc === slot.chosen) chosenPrice = tiers[k].unitPrice; });

    return '<div class="panel slot" data-slot-card="' + esc(slot.slot) + '">' +
      '<div class="slot-hd">' +
        '<span class="slot-name">' + esc(slot.label || slot.slot) + '</span>' +
        '<span class="slot-code">slot:' + esc(slot.slot) + '</span>' +
        (slot.chosen ? '<span class="chip chosen-chip">' + dot('pass') + '已选 ' + esc(slot.chosen) +
          (chosenPrice != null ? ' · ' + cny(chosenPrice) : '') + '</span>' : '') +
        '<span class="req">' + reqChips(slot) + '</span>' +
      '</div>' +
      '<div class="slot-body">' +
        '<div class="plot-wrap">' +
          '<div class="plot-cap"><span>帕累托前沿</span><span>' + pts.length + ' 点在沿 · ' + rej.length + ' 已淘汰</span></div>' +
          scatter(slot) +
          '<div class="legend">' +
            '<span><i class="sw" style="background:#9fc1d4"></i>当前选择</span>' +
            '<span><i class="sw" style="background:rgba(143,179,201,.18);border:1px solid rgba(143,179,201,.5)"></i>候选</span>' +
            '<span><i class="sw" style="background:transparent;border:1px dashed #ad863c"></i>库存 0</span>' +
            '<span>气泡面积 = 库存</span>' +
            '<span style="color:#5f7183">┈ 前沿阶梯</span>' +
            '<span style="color:#8a6f38">┊ 预算</span>' +
          '</div>' +
        '</div>' +
        '<div class="tiers">' + tierHtml + '</div>' +
      '</div>' +
      '<div class="tradeoff"><span class="tf-k">权衡</span><span class="tf-v">' + esc(slot.tradeoff || '—') + '</span></div>' +
      (slot.note ? '<div class="slot-note"><span class="sq">·</span><span>' + esc(slot.note) + '</span></div>' : '') +
      '<details class="rej"><summary><span class="caret"></span><span>被淘汰</span>' +
        '<span class="rej-n">' + rej.length + ' 颗</span></summary>' +
        '<div class="rej-list">' + (rejHtml || '<div class="empty">无淘汰记录</div>') + '</div></details>' +
      '</div>';
  }

  function selectView() {
    var slots = arr(D.select);
    var frontierTotal = slots.reduce(function (s, x) { return s + arr(x.frontier).length; }, 0);
    var rejectedTotal = slots.reduce(function (s, x) { return s + arr(x.rejected).length; }, 0);
    var chosenSum = 0;
    slots.forEach(function (s) {
      Object.keys(s.tiers || {}).forEach(function (k) {
        var t = (s.tiers || {})[k];
        if (t && t.lcsc === s.chosen) chosenSum += Number(t.unitPrice) || 0;
      });
    });

    return '<div class="stack">' +
      '<div class="panel"><div class="pb tight row" style="gap:20px;flex-wrap:wrap">' +
        '<span class="k">选型决策台</span>' +
        '<span class="k">槽位 <b class="v">' + slots.length + '</b></span>' +
        '<span class="k">前沿点 <b class="v">' + frontierTotal + '</b></span>' +
        '<span class="k">已淘汰 <b class="v">' + rejectedTotal + '</b></span>' +
        '<span class="k">已选单价合计 <b class="v">' + cny(chosenSum) + '</b></span>' +
        '<span class="k" style="margin-left:auto;color:var(--ink-4)">散点悬停可看契约明细 · 权重与重算需 wishd 服务</span>' +
      '</div></div>' +
      slots.map(slotCard).join('') +
      '<div class="foot"><span>frontier = 帕累托非支配集</span><span class="sep">/</span>' +
        '<span>stage: hard → compat → dominated 三级淘汰</span></div>' +
    '</div>';
  }

  /* ============================================================
     V4 · 校验报告
     ============================================================ */
  function locChips(d) {
    var l = d.loc;
    if (!l || typeof l !== 'object') return '';
    var out = [];
    var M = { refdes: '位号', net: 'net', docType: 'doc', layer: '层' };
    Object.keys(l).forEach(function (k) {
      if (l[k] == null) return;
      if (k === 'x' || k === 'y') return;
      out.push('<span class="loc"><b>' + esc(M[k] || k) + '</b> ' + esc(l[k]) + '</span>');
    });
    if (l.x != null && l.y != null) out.push('<span class="loc"><b>坐标</b> ' + esc(l.x) + ', ' + esc(l.y) + '</span>');
    return out.join('');
  }

  function diagHtml(layer) {
    var ds = arr(layer.diagnostics);
    if (!ds.length) return '<div class="empty">无诊断条目 · 该层 0 error / 0 warning</div>';
    return ds.map(function (d) {
      var sev = d.severity || 'info';
      var ev = d.evidence && typeof d.evidence === 'object' ? Object.keys(d.evidence).map(function (k) {
        return '<span class="ev"><b>' + esc(k) + '</b> ' + esc(fmtVal(d.evidence[k])) + '</span>';
      }).join('') : '';
      return '<div class="diag ' + esc(sev) + '" data-diag="' + esc(d.code) + '">' +
        '<div class="diag-hd">' +
          '<span class="diag-code">' + esc(d.code) + '</span>' +
          '<span class="diag-sev">' + esc(String(sev).toUpperCase()) + '</span>' +
          '<span class="diag-loc">' + locChips(d) + '</span>' +
        '</div>' +
        '<div class="diag-msg">' + esc(d.message) + '</div>' +
        (ev ? '<div class="diag-ev">' + ev + '</div>' : '') +
        (d.fixHint ? '<div class="diag-fix"><span class="arw">FIX →</span><span>' + esc(d.fixHint) + '</span></div>' : '') +
        '</div>';
    }).join('');
  }

  function layersBlock(layers, param, ns) {
    return layers.map(function (l) {
      var ds = arr(l.diagnostics);
      var open = l.status === 'fail' || (param && param === l.id);
      return '<details class="layer s-' + esc(l.status) + '" data-layer="' + esc(l.id) + '"' + (open ? ' open' : '') + '>' +
        '<summary class="layer-hd">' +
          '<span class="caret"></span>' +
          '<span class="layer-bar"></span>' +
          '<span>' +
            '<span class="layer-lab">' + esc(l.label || (LAYER_NAME[l.id] || l.id)) + '</span>' +
            '<span class="layer-id">' + esc(l.id) + '</span>' +
          '</span>' +
          '<span class="layer-sum">' + esc(l.summary || '') + (ds.length ? ' · ' + ds.length + ' 条' : '') + '</span>' +
          '<span class="layer-st ' + esc(l.status) + '">' + stCn(l.status) + '</span>' +
        '</summary>' +
        '<div class="layer-bd">' + diagHtml(l) + '</div>' +
      '</details>';
    }).join('');
  }

  function verifyView(param) {
    var layers = arr((D.verify || {}).layers);
    var gv = gateVerdict(layers);
    var errCount = 0, warnCount = 0;
    layers.forEach(function (l) {
      arr(l.diagnostics).forEach(function (d) {
        if (d.severity === 'error') errCount++;
        else if (d.severity === 'warning') warnCount++;
      });
    });

    return '<div class="stack">' +
      '<div class="panel">' +
        '<div class="ph"><span class="ttl">VERIFY</span><span class="ph-sub">门禁结论</span>' +
          '<div class="ph-r">' +
            chip(errCount + ' error', errCount ? 'fail' : 'soft') +
            chip(warnCount + ' warning', warnCount ? 'warn' : 'soft') +
            chip(gv.pass + '/' + layers.length + ' 层通过', gv.tone === 'pass' ? 'pass' : 'soft') +
          '</div></div>' +
        '<div class="gates">' + layers.map(function (l) {
          return '<button class="gate s-' + l.status + '" data-goto="verify/' + esc(l.id) + '">' +
            '<span class="g-st">' + stCn(l.status) + '</span>' +
            '<span class="g-id">' + esc(l.id) + '</span>' +
            '<span class="g-lab">' + esc(l.label) + '</span>' +
            '<span class="g-sum">' + esc(l.summary || '') + '</span></button>';
        }).join('') + '</div>' +
      '</div>' +
      '<div class="panel"><div class="pb flush">' + layersBlock(layers, param) + '</div></div>' +
      '<div class="foot"><span>失败层默认展开</span><span class="sep">/</span>' +
        '<span>code / loc / evidence / fixHint 四件套</span><span class="sep">/</span>' +
        '<span>layers = ' + layers.length + '</span></div>' +
    '</div>';
  }

  /* ============================================================
     V5 · 改版审阅
     ============================================================ */
  function diffView() {
    var df = D.diff || {}, rv = df.rev || {};
    var untouched = Number(df.untouchedAtomCount);
    if (isNaN(untouched)) untouched = 0;
    var locks = arr(df.lockedConstraints);
    var atoms = arr(df.changedAtoms);
    var hard = locks.filter(function (x) { return x.strength === 'hard'; });
    var touchedHard = hard.filter(function (x) { return x.touched === true; }).length;
    var clean = untouched === 0;
    var dl = arr((df.verification || {}).layers);
    var dgv = gateVerdict(dl);

    var lockHtml = locks.map(function (l) {
      var isHard = l.strength === 'hard';
      return '<div class="lock ' + (isHard ? 'hard' : 'soft') + '" data-lock="' + esc(l.id) + '">' +
        '<span class="lock-id">' + esc(l.id) + '</span>' +
        '<span class="lock-txt">' + esc(l.text) + '</span>' +
        '<span class="lock-r">' +
          '<span class="lock-st">' + esc(String(l.strength).toUpperCase()) + '</span>' +
          '<span class="touch' + (l.touched ? ' touched' : '') + '">touched: ' + String(l.touched === true) + '</span>' +
        '</span></div>';
    }).join('');

    var atomRows = atoms.map(function (a) {
      return '<tr data-atom="' + esc(a.id) + '">' +
        '<td><span class="art-kind">' + esc(a.docType) + '</span></td>' +
        '<td><span class="mname" style="font-size:11px">' + esc(a.type) + '</span></td>' +
        '<td><span class="art-sha">' + esc(a.id) + '</span></td>' +
        '<td><span class="atom-k ' + esc(a.kind) + '">' + esc(a.kind) + '</span></td></tr>';
    }).join('');

    return '<div class="stack">' +
      '<div class="grid g12">' +
        '<div class="panel tick c5">' +
          '<div class="ph"><span class="ttl">UNTOUCHED</span><span class="ph-sub">未受影响区域</span>' +
            '<div class="ph-r">' + chip(clean ? '零 diff' : '有差异', clean ? 'pass' : 'fail') + '</div></div>' +
          '<div class="zero"><div class="zero-n">' + untouched + '</div>' +
            '<div class="zero-meta"><div class="zero-k">未受影响原子数</div>' +
              '<div class="zero-s">untouchedAtomCount<br>变更集之外被改动的 IR 记录</div></div></div>' +
          '<div class="zero-proof">' +
            '<svg width="13" height="13" viewBox="0 0 13 13" style="flex:none;margin-top:2px" aria-hidden="true">' +
              '<path d="M2.2 6.9 5 9.7 10.8 3.6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
            '<span>' + (clean
              ? '变更集之外的 IR 区域零 diff —— 本次改版未产生副作用，未受影响区域与 rev ' + esc(rv.from) + ' 完全一致。'
              : '存在 ' + untouched + ' 处变更集之外的改动，需逐条复核。') + '</span></div>' +
        '</div>' +

        '<div class="panel c7">' +
          '<div class="ph"><span class="ttl">INTENT</span><span class="ph-sub">改版意图</span>' +
            '<div class="ph-r">' + chip('rev ' + esc(rv.from == null ? '?' : rv.from) + ' → ' + esc(rv.to == null ? '?' : rv.to), 'info') + '</div></div>' +
          '<div class="intent"><span class="intent-q">“</span><span class="intent-t">' + esc(df.intent || '—') + '</span></div>' +
          '<div class="statgrid">' +
            '<div class="statcell"><div class="k">变更原子</div><div class="v-lg">' + atoms.length + '</div></div>' +
            '<div class="statcell"><div class="k">锁定约束</div>' +
              '<div class="v-lg">' + locks.length + ' <span class="sm dim">/ hard ' + hard.length + '</span></div></div>' +
            '<div class="statcell"><div class="k">复校验</div>' +
              '<div class="v-lg" style="color:' + (dgv.tone === 'pass' ? 'var(--pass-t)' : 'var(--warn-t)') + '">' +
              dgv.pass + '/' + dl.length + ' <span class="sm dim">层 pass</span></div></div>' +
          '</div>' +
        '</div>' +

        '<div class="panel c7">' +
          '<div class="ph"><span class="ttl">ATOMS</span><span class="ph-sub">变更原子表</span>' +
            '<div class="ph-r"><span class="ph-sub">' + atoms.length + ' 条</span></div></div>' +
          '<div class="pb flush"><table class="t"><thead><tr>' +
            '<th style="width:24%">docType</th><th style="width:20%">type</th>' +
            '<th style="width:40%">id</th><th>kind</th>' +
          '</tr></thead><tbody>' + (atomRows || '<tr><td colspan="4" class="dim">无变更</td></tr>') + '</tbody></table></div>' +
        '</div>' +

        '<div class="panel c5">' +
          '<div class="ph"><span class="ttl">LOCKED</span><span class="ph-sub">锁定约束清单</span>' +
            '<div class="ph-r">' + chip('hard ' + hard.length + ' / soft ' + (locks.length - hard.length), 'soft') + '</div></div>' +
          '<div>' + (lockHtml || '<div class="empty">无锁定约束</div>') + '</div>' +
          '<div class="art-note"><span>hard 约束未被触碰 <b>' + (hard.length - touchedHard) + '/' + hard.length + '</b></span>' +
            '<span>请求解锁 <b>' + touchedHard + '</b></span></div>' +
        '</div>' +

        '<div class="panel c12">' +
          '<div class="ph"><span class="ttl">RE-VERIFY</span><span class="ph-sub">改版后复校验</span>' +
            '<div class="ph-r">' + chip(dgv.tone === 'pass' ? '全部通过' : stCn(dgv.tone),
              dgv.tone === 'pass' ? 'pass' : 'warn') + '</div></div>' +
          '<div class="gates">' + (dl.length ? dl.map(function (l) {
            return '<button class="gate s-' + l.status + '" data-goto="verify/' + esc(l.id) + '">' +
              '<span class="g-st">' + stCn(l.status) + '</span>' +
              '<span class="g-id">' + esc(l.id) + '</span>' +
              '<span class="g-lab">' + esc(l.label) + '</span>' +
              '<span class="g-sum">' + esc(l.summary || '') + '</span></button>';
          }).join('') : '<div class="empty">无复校验数据</div>') + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="foot"><span>diff.rev ' + esc(rv.from) + ' → ' + esc(rv.to) + '</span><span class="sep">/</span>' +
        '<span>锁定约束 = 改版不可越过的边界</span></div>' +
    '</div>';
  }

  /* ============================================================
     V6 · 产物
     ============================================================ */
  function fmtSize(kb) {
    var n = Number(kb);
    if (isNaN(n)) return '—';
    return n >= 1024 ? (n / 1024).toFixed(1) + ' MB' : n + ' KB';
  }
  function verTone(v) {
    var s = String(v || '');
    if (!s || s === '—' || s === '-') return 'soft';
    if (/(ok|pass|complete|valid)/i.test(s)) return 'pass';
    return 'info';
  }

  function artifactsView() {
    var arts = arr(D.artifacts);
    var totalKb = arts.reduce(function (s, a) { return s + (Number(a.sizeKb) || 0); }, 0);
    var cmd = pick(D.meta || {}, 'reproduce', '');

    var rows = arts.map(function (a) {
      return '<tr data-artifact="' + esc(a.name) + '">' +
        '<td><span class="art-name">' + esc(a.name) + '</span></td>' +
        '<td><span class="art-kind">' + esc(a.kind) + '</span></td>' +
        '<td class="art-size">' + esc(fmtSize(a.sizeKb)) + '</td>' +
        '<td><span class="art-sha">' + esc(a.sha256 || '—') + '</span></td>' +
        '<td>' + chip(a.verified || '—', verTone(a.verified)) + '</td></tr>';
    }).join('');

    return '<div class="stack">' +
      '<div class="panel">' +
        '<div class="ph"><span class="ttl">ARTIFACTS</span><span class="ph-sub">产物清单</span>' +
          '<div class="ph-r">' + chip(arts.length + ' files', 'soft') + chip(fmtSize(totalKb), 'soft') + '</div></div>' +
        '<div class="pb flush"><table class="t"><thead><tr>' +
          '<th style="width:30%">文件</th><th style="width:19%">类型</th>' +
          '<th style="width:11%;text-align:right">大小</th><th style="width:21%">SHA-256</th><th>校验状态</th>' +
        '</tr></thead><tbody>' + (rows || '<tr><td colspan="5" class="dim">无产物</td></tr>') + '</tbody></table></div>' +
        '<div class="art-note"><span>合计 <b>' + fmtSize(totalKb) + '</b></span>' +
          '<span>已校验 <b>' + arts.filter(function (a) { return verTone(a.verified) === 'pass'; }).length + '/' + arts.length + '</b></span>' +
          '<span>generator <b>' + esc(pick(D.meta || {}, 'generator', '—')) + '</b></span>' +
          '<span>sha 前缀为截断显示，完整值见 MANIFEST</span></div>' +
      '</div>' +

      '<div class="panel">' +
        '<div class="ph"><span class="ttl">REPRODUCE</span><span class="ph-sub">复现命令</span>' +
          '<div class="ph-r">' + chip('seed ' + pick(D.meta || {}, 'seed', '—'), 'soft') + '</div></div>' +
        '<div class="pb">' +
          '<div class="cmd"><span class="cmd-txt"><span class="pr">$</span>' + esc(cmd || '—') + '</span>' +
            '<button class="btn" data-copy="' + esc(cmd) + '">复制命令</button></div>' +
          '<div class="art-note" style="border-top:0;padding:10px 0 0">' +
            '<span>同一 seed + spec 可复现已校验的产物</span>' +
            '<span>生成于 <b>' + esc(ts(pick(D.meta || {}, 'generatedAt', ''))) + '</b></span></div>' +
        '</div>' +
      '</div>' +
      '<div class="foot"><span>下载 / 打开工程需 wishd 服务</span><span class="sep">/</span>' +
        '<span>静态报告内仅含清单</span></div>' +
    '</div>';
  }

  /* ============================================================
     审查 · A 路径实跑（review / pcb / shots）
     —— 契约：ui/DATA-CONTRACT-v2.md
     —— 三条硬规则：① mustFix 与 blocked 视觉分区；② skipped 必须显式列出；
        ③ 没有数据就整块隐藏，不画空框。
     ============================================================ */
  var AREA_CN = { sch: '原理图', pcb: 'PCB', dfm: 'DFM' };
  var CHECK_TTL = {
    erc: ['ERC', '电气规则检查'],
    pcbDrc: ['PCB DRC', '布局规则检查'],
    dfm: ['DFM', '可制造性检查']
  };
  var SEV_CN = { error: 'ERROR', warning: 'WARN', info: 'INFO' };

  function areaCn(a) { return (a == null || a === '') ? '—' : (AREA_CN[a] || String(a)); }
  function sevCn(s) { return SEV_CN[s] || String(s == null ? '' : s).toUpperCase(); }

  function fmtBytes(b) {
    var n = Number(b);
    if (b == null || isNaN(n)) return '—';
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return n + ' B';
  }

  /* meta.source 是枚举（契约 v2.1 第 4 条）：a-path / b-path / mixed。
     mixed 必须一眼看出"两部分不同源"，否则读者会跨块相加读数。 */
  var SOURCE_CN = {
    'a-path': { cn: 'A 路径实跑', tone: 'pass', note: 'review / pcb / shots 来自编辑器实跑' },
    'b-path': { cn: 'B 路径文件', tone: 'info', note: '数据来自报告文件，没有编辑器实跑' },
    'mixed': { cn: '混合', tone: 'warn', note: 'A 路径实跑与 B 路径文件两部分不同源，不是同一次运行' }
  };

  function sourceOf(meta) {
    var m = meta || {};
    var s = String(m.source == null ? '' : m.source).toLowerCase();
    if (!s) return null;
    var x = SOURCE_CN[s];
    return { key: s, cn: x ? x.cn : s, tone: x ? x.tone : 'soft', note: x ? x.note : '未定义的来源枚举' };
  }

  /* 报告头部徽标：数据来源 + （mixed 时）不同源标记 */
  function sourceBadge(meta) {
    var x = sourceOf(meta);
    if (!x) return '';
    var mixed = x.key === 'mixed';
    return '<span class="srctag sr-' + esc(x.key) + '" data-source="' + esc(x.key) + '"' +
      (mixed ? ' data-source-mixed="1"' : '') + ' title="' + esc(x.note) + '">' +
      '<span class="sr-k">数据来源</span>' +
      '<span class="sr-v">' + esc(x.cn) + '</span>' +
      (mixed ? '<span class="sr-x">A+B 不同源</span>' : '') +
    '</span>';
  }

  function sourceLine(meta) {
    var x = sourceOf(meta);
    if (!x) return '数据来源未标注（meta.source 缺失）';
    return '数据来源 ' + x.cn + ' · ' + x.note;
  }

  function reviewObj() { return (D.review && typeof D.review === 'object') ? D.review : null; }
  function pcbObj() { return (D.pcb && typeof D.pcb === 'object') ? D.pcb : null; }
  /* 只有拿到内联 data URI 的截图才算可渲染；只有路径的条目不上屏（保持零外链） */
  function shotList() {
    return arr(D.shots).filter(function (s) { return s && typeof s.dataUri === 'string' && s.dataUri; });
  }
  function hasV2() { return !!(reviewObj() || pcbObj() || shotList().length); }

  function verdictOf(rv) {
    var v = String((rv && rv.verdict) || '').toLowerCase();
    var tone = (v === 'pass' || v === 'warn' || v === 'fail') ? v : 'info';
    var cn = { pass: '本次实跑全部检查通过', warn: '有需要处理的项', fail: '存在未通过项', info: '本次实跑没有给出结论' }[tone];
    return { v: v || '—', tone: tone, cn: cn };
  }

  /* 出现的检查块（全部由数据决定，缺哪个就不渲染哪个） */
  function checkKeys(rv) {
    var out = [];
    if (!rv) return out;
    if (rv.schematic && rv.schematic.erc) out.push('erc');
    if (rv.pcbDrc) out.push('pcbDrc');
    if (rv.dfm) out.push('dfm');
    return out;
  }

  /* ---------- mustFix ↔ issues 去重（契约 v2.1 第 1 条） ----------
     mustFix 是各块 issues 的聚合视图，不是独立问题集：每条 ref = "块#code@块内序号"。
     页面只允许同一个 ref 出现一次 ——「可修」分区里放 mustFix 本体（带 fixHint），
     块内 issues 里同 ref 的那条只留「↑ 已列入可修」+ 弱化，不再展开第二份提示。
     匹配只认 ref，不比对 message 文本（文本可能被后端改写，ref 才是稳定键）。 */
  var REF_BLOCK = {          /* 渲染块 id → 后端可能写进 ref 的块名（含早期别名） */
    erc: ['schematic.erc', 'sch', 'erc'],
    pcbDrc: ['pcbDrc', 'pcb', 'drc'],
    dfm: ['dfm']
  };

  function parseRef(ref) {
    if (typeof ref !== 'string' || ref.indexOf('#') < 0) return null;
    var i = ref.indexOf('#');
    var block = ref.slice(0, i);
    var tail = ref.slice(i + 1);
    var at = tail.lastIndexOf('@');
    var idx = 0;
    if (at >= 0) {
      idx = Number(tail.slice(at + 1));
      tail = tail.slice(0, at);
    }
    if (!block || !tail) return null;
    return { block: block, code: tail, idx: isNaN(idx) ? 0 : idx, raw: ref };
  }

  /* mustFix[] → {"块#code@序号": mustFix 条目} */
  function buildFixIndex(mustFix) {
    var byKey = {};
    arr(mustFix).forEach(function (it) {
      var r = parseRef(it && it.ref);
      if (r) byKey[r.block + '#' + r.code + '@' + r.idx] = it;
    });
    return byKey;
  }

  /* 某块第 i 条 issue 是否已被 mustFix 收录；命中则返回那条 mustFix */
  function fixFor(idxMap, blockId, code, i) {
    if (!idxMap) return null;
    var names = REF_BLOCK[blockId] || [blockId];
    for (var k = 0; k < names.length; k++) {
      var hit = idxMap[names[k] + '#' + code + '@' + i];
      if (hit) return hit;
    }
    return null;
  }

  /* 该块该序号的规范 ref 写法（用于 data 属性与提示，便于自检对齐） */
  function refOf(blockId, code, i) {
    var names = REF_BLOCK[blockId] || [blockId];
    return names[0] + '#' + code + '@' + i;
  }

  /* 已在本页被 mustFix 认领的 ref 集合（用来判断 mustFix 有没有落空的 ref） */
  function linkedRefSet(rv, idxMap) {
    var set = {};
    checkKeys(rv).forEach(function (k) {
      var d = (k === 'erc') ? ((rv.schematic || {}).erc || {}) : (rv[k] || {});
      arr(d.issues).forEach(function (it, i) {
        var f = fixFor(idxMap, k, it.code, i);
        if (f && typeof f.ref === 'string') set[f.ref] = true;
      });
    });
    return set;
  }

  function issueRows(issues, blockId, idxMap) {
    var list = arr(issues);
    if (!list.length) return '<div class="zone-empty">无 issue（该块没有报出问题）</div>';
    return list.map(function (it, i) {
      var sev = it.severity || 'info';
      var ref = refOf(blockId, it.code, i);
      var fix = fixFor(idxMap, blockId, it.code, i);
      return '<div class="diag ' + esc(sev) + (fix ? ' linked' : '') + '" data-issue="' + esc(it.code) + '"' +
        ' data-issue-ref="' + esc(ref) + '"' + (fix ? ' data-issue-linked="1"' : '') + '>' +
        '<div class="diag-hd">' +
          '<span class="diag-code">' + esc(it.code) + '</span>' +
          '<span class="diag-sev">' + esc(sevCn(sev)) + '</span>' +
          (it.area ? '<span class="loc"><b>area</b> ' + esc(it.area) + '</span>' : '') +
          (fix ? '<span class="mk-linked" title="同一条问题已在「可修」分区列出，提示不在这里重复">↑ 已列入可修</span>' : '') +
        '</div>' +
        '<div class="diag-msg">' + esc(it.message) + '</div>' +
        (fix
          ? '<div class="diag-nolink">FIX 提示见上区「可修」· 同一 <code>' + esc(ref) + '</code> 只展开一次</div>'
          : (it.fixHint ? '<div class="diag-fix"><span class="arw">FIX →</span><span>' + esc(it.fixHint) + '</span></div>' : '')) +
        '</div>';
    }).join('');
  }

  /* skipped = 没检查，不等于通过：永远显式列出，空也要说清"没跳过" */
  function skippedBox(skipped) {
    var list = arr(skipped);
    return '<div class="skipped">' +
      '<div class="sk-hd"><span class="sk-tag">未检查</span>' +
        '<span class="sk-note">跳过 ≠ 通过 · 下列项目这次没有跑</span></div>' +
      (list.length
        ? '<ul>' + list.map(function (s) {
            return '<li data-skipped="' + esc(s) + '"><span class="sk-dash">—</span><span>' + esc(s) + '</span></li>';
          }).join('') + '</ul>'
        : '<div class="sk-none">本次没有任何检查项被跳过</div>') +
      '</div>';
  }

  /* dfm.checked = [{key, ok}]（契约 v2.1 第 2 条）：ok=false 是"检查了但没通过"，
     不能一律显示成"已检查"。v2.0 的 string[] 没有结论字段 → 中性态，不假装通过。 */
  function checkedBox(checked) {
    var list = arr(checked);
    if (!list.length) return '';
    var ngN = 0, okN = 0, naN = 0;
    var rows = list.map(function (c) {
      var isObj = !!c && typeof c === 'object';
      var key = isObj ? (c.key == null ? '' : c.key) : c;
      var okv = isObj && c.ok === true;
      var ng = isObj && c.ok === false;
      if (ng) ngN++; else if (okv) okN++; else naN++;
      var tone = ng ? 'ng' : (okv ? 'ok' : 'na');
      var state = ng ? '0' : (okv ? '1' : '?');
      var title = ng ? '检查了但没通过 · 对应问题在 issues 里'
        : (okv ? '检查通过' : '这条没有结论字段（≠ 通过）');
      return '<span class="ck ' + tone + '" data-checked="' + esc(key) + '" data-checked-ok="' + state + '"' +
        ' title="' + esc(title) + '"><i class="ck-ic">' + (okv ? '✓' : (ng ? '✕' : '·')) + '</i>' + esc(key) + '</span>';
    }).join('');
    var sum = ngN
      ? '<span class="ck-sum ng" data-checked-sum="' + okN + '/' + list.length + '">' +
          okN + '/' + list.length + ' 通过 · ' + ngN + ' 项没通过</span>'
      : (naN ? '<span class="ck-sum na" data-checked-sum="na">' + naN + ' 项无结论</span>'
             : '<span class="ck-sum ok" data-checked-sum="' + okN + '/' + list.length + '">全部通过</span>');
    return '<div class="checked">' +
      '<span class="ck-hd">已检查</span>' + sum + rows + '</div>';
  }

  function schExtra(sch) {
    if (!sch) return '';
    var cells = [
      ['器件', pick(sch, 'components', '—'), 'pcs'],
      ['网络', pick(sch, 'nets', '—'), 'net'],
      ['引脚', pick(sch, 'pins', '—'), 'pin']
    ].map(function (x) {
      return '<div><div class="sk">' + esc(x[0]) + '</div><div class="sv">' + esc(x[1]) +
        '<span class="su">' + esc(x[2]) + '</span></div></div>';
    }).join('');
    var single = arr(sch.singlePinNets);
    return '<div class="chk-extra">' +
      '<div class="specgrid">' + cells + '</div>' +
      '<div class="pinrow"><span class="pr-hd">单引脚网络</span>' +
        (single.length
          ? single.map(function (n) { return '<span class="loc warn" data-single-pin="' + esc(n) + '">' + esc(n) + '</span>'; }).join('')
          : '<span class="dim">无</span>') +
      '</div></div>';
  }

  function checkBlock(id, data, extra, idxMap) {
    var d = data || {};
    var ttl = CHECK_TTL[id] || [id, ''];
    var issues = arr(d.issues);
    var skipped = arr(d.skipped);
    var checked = arr(d.checked);
    var ckNg = checked.filter(function (c) { return c && typeof c === 'object' && c.ok === false; }).length;
    var errs = d.errors != null ? Number(d.errors) : issues.filter(function (x) { return x.severity === 'error'; }).length;
    var warns = d.warnings != null ? Number(d.warnings) : issues.filter(function (x) { return x.severity === 'warning'; }).length;
    var tone = errs ? 'fail' : (ckNg ? 'fail' : (warns ? 'warn' : (skipped.length ? 'info' : 'pass')));
    return '<div class="panel chk" data-check="' + esc(id) + '">' +
      '<div class="chk-hd">' +
        '<span class="chk-bar s-' + tone + '"></span>' +
        '<span class="chk-ttl">' + esc(ttl[0]) + '</span>' +
        '<span class="chk-sub">' + esc(ttl[1]) + '</span>' +
        '<span class="chk-r">' +
          chip(errs + ' error', errs ? 'fail' : 'soft') +
          chip(warns + ' warning', warns ? 'warn' : 'soft') +
          chip(issues.length + ' issue', issues.length ? 'info' : 'soft') +
          (ckNg ? chip(ckNg + ' 项检查未过', 'fail') : (checked.length ? chip('检查项全通过', 'pass') : '')) +
          (skipped.length ? chip(skipped.length + ' 未检查', 'info') : '') +
        '</span>' +
      '</div>' +
      (extra || '') +
      '<div class="chk-body">' +
        '<div class="chk-col">' + issueRows(issues, id, idxMap) + '</div>' +
        '<div class="chk-col side">' + checkedBox(checked) + skippedBox(skipped) + '</div>' +
      '</div>' +
    '</div>';
  }

  function zoneShell(kind, title, hint, count, body) {
    return '<div class="panel zone zone-' + kind + '" data-zone="' + kind + '">' +
      '<div class="zone-hd">' +
        '<span class="zh-dot"></span>' +
        '<span class="zh-ttl">' + esc(title) + '</span>' +
        '<span class="zh-n">' + count + '</span>' +
        '<span class="zh-hint">' + esc(hint) + '</span>' +
      '</div>' +
      '<div class="zone-bd">' + body + '</div>' +
    '</div>';
  }

  function mustFixBody(list, linked) {
    if (!list.length) return '<div class="zone-empty">本次运行的 mustFix 为空 · 没有可修问题</div>';
    var seen = {};
    return list.map(function (it) {
      var ref = typeof it.ref === 'string' ? it.ref : '';
      var dup = !!(ref && seen[ref]);
      if (ref) seen[ref] = true;
      var orphan = !!ref && !(linked && linked[ref]);
      return '<div class="fix" data-mustfix="' + esc(it.code) + '"' +
        (ref ? ' data-mustfix-ref="' + esc(ref) + '"' : '') +
        (dup ? ' data-mustfix-dup="1"' : '') +
        (orphan ? ' data-mustfix-orphan="1"' : '') + '>' +
        '<div class="fix-hd">' +
          '<span class="area">' + esc(areaCn(it.area)) + '</span>' +
          '<span class="fix-code">' + esc(it.code) + '</span>' +
          (ref ? '<span class="fix-ref" title="来源 issue：块#code@块内序号">' + esc(ref) + '</span>' : '') +
        '</div>' +
        '<div class="fix-msg">' + esc(it.message) + '</div>' +
        (dup
          ? '<div class="fix-note">同一 ref 已在上一条列出 · 这里不再重复展开 FIX 提示</div>'
          : '<div class="fix-hint"><span class="arw">FIX →</span><span>' + esc(it.fixHint == null ? '—' : it.fixHint) + '</span></div>') +
        (orphan ? '<div class="fix-note">这条 ref 在本页没有对应 issue（来源块未渲染），所以不会在检查块里出现第二次</div>' : '') +
      '</div>';
    }).join('');
  }

  function blockedBody(list) {
    if (!list.length) return '<div class="zone-empty">本次运行的 blocked 为空 · 没有环境限制项</div>';
    return list.map(function (it) {
      return '<div class="fix blk" data-blocked="' + esc(it.code) + '">' +
        '<div class="fix-hd">' +
          '<span class="area">' + esc(areaCn(it.area)) + '</span>' +
          '<span class="fix-code">' + esc(it.code) + '</span>' +
        '</div>' +
        '<div class="fix-msg">' + esc(it.message) + '</div>' +
        '<div class="blk-why"><span class="bw-hd">为什么改不了</span>' +
          '<span class="bw-t">' + esc(it.reason == null ? '—' : it.reason) + '</span></div>' +
      '</div>';
    }).join('');
  }

  function vcell(k, v, tone) {
    return '<div class="vcell"><div class="k">' + esc(k) + '</div>' +
      '<div class="v-lg' + (tone ? ' t-' + tone : '') + '">' + esc(v) + '</div></div>';
  }

  function verdictPanel(rv) {
    var vi = verdictOf(rv);
    var mf = arr(rv.mustFix), bl = arr(rv.blocked);
    var meta = D.meta || {};
    return '<div class="panel tick vcard v-' + vi.tone + '" data-verdict="' + esc(vi.v) + '">' +
      '<div class="vbody">' +
        '<div class="vleft">' +
          '<div class="vtag">' + dot(vi.tone) + '<span class="vval">' + esc(stCn(vi.v)) + '</span></div>' +
          '<div class="vcn">' + esc(vi.cn) + '</div>' +
          '<div class="vsrc">' + esc(sourceLine(meta)) +
            ' · schema ' + esc(pick(meta, 'schema', '—')) + '</div>' +
        '</div>' +
        '<div class="vcells">' +
          vcell('可修 mustFix', mf.length, mf.length ? 'warn' : 'pass') +
          vcell('环境限制 blocked', bl.length, bl.length ? 'info' : 'pass') +
          vcell('检查块', checkKeys(rv).length, '') +
          vcell('备注', arr(rv.notes).length, '') +
        '</div>' +
      '</div>' +
    '</div>';
  }

  function pcbPanel(pcb) {
    var hasOutline = pcb.hasOutline === true;
    var outlineCount = pick(pcb, 'outlineCount', '—');
    var stats = [
      ['元件', pick(pcb, 'components', '—'), 'pcs', 'components'],
      ['焊盘', pick(pcb, 'pads', '—'), 'pad', 'pads'],
      ['板框图元', outlineCount, 'obj', 'outlineCount'],
      ['飞线', pick(pcb, 'ratlines', '—'), 'net', 'ratlines']
    ].map(function (x) {
      return '<div data-pcb-stat="' + x[3] + '"><div class="sk">' + esc(x[0]) + '</div>' +
        '<div class="sv">' + esc(x[1]) + '<span class="su">' + esc(x[2]) + '</span></div></div>';
    }).join('');
    var des = arr(pcb.designators);
    var warns = arr(pcb.warnings);

    return '<div class="panel" data-pcb="' + esc(pick(pcb, 'name', '—')) + '">' +
      '<div class="ph"><span class="ttl">PCB</span><span class="ph-sub">板级状态</span>' +
        '<div class="ph-r">' +
          chip(esc(pick(pcb, 'name', '—')), 'soft') +
          chip(hasOutline ? '有板框' : '无板框', hasOutline ? 'pass' : 'fail') +
        '</div></div>' +
      '<div class="pb">' +
        '<div class="specgrid" data-pcb-outline="' + (hasOutline ? '1' : '0') + '">' + stats + '</div>' +
        (hasOutline
          ? '<div class="okbar"><span class="ok-ic">✓</span><span>板框图元 ' + esc(outlineCount) + ' 个 · Gerber 可导出外形层</span></div>'
          : '<div class="warnbar" data-pcb-warn="no-outline">' +
              '<span class="wb-ic">!</span>' +
              '<span class="wb-body"><b>Gerber 缺外形层 → 无法下单</b>' +
                '<span>hasOutline=false · 板框图元 ' + esc(outlineCount) + ' 个。CAM 无法识别板外形，工厂不会接这批文件；' +
                '先补板框再出制造件，否则后面所有 DRC / DFM 结论都缺一层依据。</span></span>' +
            '</div>') +
      '</div>' +
      '<div class="desrow"><span class="dr-hd">位号</span>' +
        (des.length
          ? des.map(function (d) { return '<span class="loc" data-designator="' + esc(d) + '">' + esc(d) + '</span>'; }).join('')
          : '<span class="dim">无</span>') +
        (warns.length ? '<span class="dr-warn">' + warns.map(function (w) { return '<span data-pcb-warning="' + esc(w) + '">' + esc(w) + '</span>'; }).join(' · ') + '</span>' : '') +
      '</div>' +
    '</div>';
  }

  function shotsPanel(list) {
    if (!list.length) return '';
    return '<div class="panel" data-shots="' + list.length + '">' +
      '<div class="ph"><span class="ttl">SHOTS</span><span class="ph-sub">实跑截图</span>' +
        '<div class="ph-r">' + chip(list.length + ' 张', 'soft') + chip('内联 data URI', 'soft') + '</div></div>' +
      '<div class="pb flush"><div class="shots">' +
        list.map(function (s, i) {
          var kind = s.kind || ('shot' + (i + 1));
          var w = Number(s.width), h = Number(s.height);
          var hasDim = s.width != null && s.height != null && !isNaN(w) && !isNaN(h) && w > 0 && h > 0;
          /* width/height 是像素值：给 <img> 定死宽高比，图没解码完也不跳版；
             CSS 上再 max-width:100% + height:auto，保证不溢出容器 */
          return '<figure class="shot" data-shot="' + esc(kind) + '">' +
            '<div class="shot-fr"><img src="' + esc(s.dataUri) + '" alt="' + esc(kind + ' 截图') + '"' +
              (hasDim ? ' width="' + w + '" height="' + h + '"' : '') +
              ' loading="lazy" decoding="async"></div>' +
            '<figcaption><span class="sn-k">' + esc(kind) + '</span>' +
              '<span class="sn-p">' + esc(pick(s, 'path', '—')) + '</span>' +
              (hasDim
                ? '<span class="sn-d" data-shot-size="' + w + 'x' + h + '">' + w + '×' + h + 'px</span>'
                : '<span class="sn-d dim" title="数据里没有 width/height，加载时可能跳版">尺寸未给</span>') +
              (s.bytes != null ? '<span class="sn-b">' + esc(fmtBytes(s.bytes)) + '</span>' : '') +
            '</figcaption></figure>';
        }).join('') +
      '</div></div>' +
    '</div>';
  }

  function notesPanel(notes) {
    var list = arr(notes);
    if (!list.length) return '';
    return '<div class="panel">' +
      '<div class="ph"><span class="ttl">NOTES</span><span class="ph-sub">检查口径与备注</span>' +
        '<div class="ph-r"><span class="ph-sub">' + list.length + ' 条</span></div></div>' +
      '<ul class="list">' + list.map(function (n, i) {
        return '<li data-note="' + i + '"><span class="idx">N' + (i + 1) + '</span><span>' + esc(n) + '</span></li>';
      }).join('') + '</ul>' +
    '</div>';
  }

  function reviewView() {
    var rv = reviewObj();
    var pcb = pcbObj();
    var shots = shotList();
    var out = [];
    var meta = D.meta || {};

    if (rv) {
      var idxMap = buildFixIndex(rv.mustFix);
      var linked = linkedRefSet(rv, idxMap);
      out.push(verdictPanel(rv));
      /* 核心分区：可修 / 环境限制，两块并排但彻底分开 */
      out.push('<div class="grid g12">' +
        '<div class="c7">' + zoneShell('mustfix', '可修（按提示修改后重跑）',
          '工具或模型能直接处理 · 重跑后应消失', arr(rv.mustFix).length, mustFixBody(arr(rv.mustFix), linked)) + '</div>' +
        '<div class="c5">' + zoneShell('blocked', '环境限制（重画无用，需换环境或人工处理）',
          '不是画错 · 重跑不会变', arr(rv.blocked).length, blockedBody(arr(rv.blocked))) + '</div>' +
      '</div>');
      checkKeys(rv).forEach(function (k) {
        if (k === 'erc') out.push(checkBlock('erc', rv.schematic.erc, schExtra(rv.schematic), idxMap));
        else out.push(checkBlock(k, rv[k], '', idxMap));
      });
      if (arr(rv.notes).length) out.push(notesPanel(rv.notes));
    }

    if (pcb) out.push(pcbPanel(pcb));
    if (shots.length) out.push(shotsPanel(shots));

    out.push('<div class="foot"><span>' + esc(sourceLine(meta)) + '</span>' +
      '<span class="sep">/</span><span>schema ' + esc(pick(meta, 'schema', '—')) + '</span>' +
      '<span class="sep">/</span><span>可修与 blocked 分开计数，避免"重画能解决"的误判</span>' +
      '<span class="sep">/</span><span>同一 ref 只展开一次提示 · 截图内联无外链</span></div>');

    return '<div class="stack">' + out.join('') + '</div>';
  }

  /* ============================================================
     路由 / 外壳
     ============================================================ */
  var NAV = [
    { k: 'overview', code: '01', name: '概览' },
    { k: 'spec', code: '02', name: 'Spec' },
    { k: 'select', code: '03', name: '选型' },
    { k: 'verify', code: '04', name: '校验' },
    { k: 'review', code: '05', name: '审查', need: 'v2' },
    { k: 'diff', code: '06', name: '改版' },
    { k: 'artifacts', code: '07', name: '产物' }
  ];

  /* v2 字段全缺时（纯 B 路径报告）审查视图整项不出现，导航保持 6 项 */
  function navItems() {
    return NAV.filter(function (n) { return n.need !== 'v2' || hasV2(); });
  }

  var DESCS = {
    overview: '工程标识 · 成本 · 门禁总状态',
    spec: '功能块 · 指标容差 · 假设与未决',
    select: '帕累托前沿 · 三档权衡 · 淘汰归因',
    verify: '门禁结论 · 诊断 · 修复建议',
    review: 'A 路径实跑 · 可修 / 环境限制 · ERC/DRC/DFM · PCB 状态 · 截图',
    diff: '锁定约束 · 变更原子 · 零 diff 证明',
    artifacts: '文件清单 · 校验 · 复现命令'
  };

  function renderView(k, param) {
    if (k === 'spec') return specView();
    if (k === 'select') return selectView();
    if (k === 'verify') return verifyView(param);
    if (k === 'review') return reviewView();
    if (k === 'diff') return diffView();
    if (k === 'artifacts') return artifactsView();
    return overview();
  }

  function badgeFor(k) {
    var layers = arr((D.verify || {}).layers);
    var gv = gateVerdict(layers);
    if (k === 'overview') {
      return {
        t: gv.tone, n: gv.fail ? gv.fail + 'F' : (gv.warn ? gv.warn + 'W' : 'OK'),
        hint: gv.fail + ' 层 FAIL · ' + gv.warn + ' 层 WARN · ' + gv.pass + ' 层 PASS'
      };
    }
    if (k === 'spec') {
      var q = arr((D.spec || {}).openQuestions).length;
      return { t: q ? 'warn' : '', n: q + 'Q', hint: q + ' 个未决问题' };
    }
    if (k === 'select') {
      var n = arr(D.select).length;
      return { t: '', n: String(n), hint: n + ' 个选型槽位' };
    }
    if (k === 'verify') {
      var f = 0;
      layers.forEach(function (l) { if (l.status === 'fail') f++; });
      return { t: gv.tone, n: String(f), hint: f + ' 层未通过，共 ' + layers.length + ' 层' };
    }
    if (k === 'review') {
      var rv = reviewObj();
      var n = rv ? (arr(rv.mustFix).length + arr(rv.blocked).length) : 0;
      var vv = verdictOf(rv || {});
      return { t: vv.tone, n: String(n), hint: '可修 ' + (rv ? arr(rv.mustFix).length : 0) +
        ' · 环境限制 ' + (rv ? arr(rv.blocked).length : 0) + ' · verdict ' + vv.v };
    }
    if (k === 'diff') {
      var u = pick(D.diff || {}, 'untouchedAtomCount', '—');
      return { t: Number(u) === 0 ? 'pass' : 'fail', n: String(u), hint: '未受影响原子数 ' + u };
    }
    var a = arr(D.artifacts).length;
    return { t: '', n: String(a), hint: a + ' 个产物文件' };
  }

  function shell(key, param) {
    var p = D.project || {}, sp = D.spec || {}, meta = D.meta || {};
    var layers = arr((D.verify || {}).layers);
    var badge = badgeFor(key);
    var navAll = navItems();

    var nav = navAll.map(function (n) {
      var b = badgeFor(n.k);
      return '<button class="nav-item" data-nav="' + n.k + '" title="' + esc(b.hint) + '"' + (n.k === key ? ' aria-current="page"' : '') + '>' +
        '<span class="nv-code">' + n.code + '</span>' +
        '<span class="nv-name">' + esc(n.name) + '</span>' +
        '<span class="nv-badge t-' + (b.t || '') + '">' + esc(b.n) + '</span></button>';
    }).join('');

    var mini = layers.map(function (l) {
      return '<i class="s-' + esc(l.status) + '" title="' + esc(l.label + ' · ' + stCn(l.status) + ' · ' + (l.summary || '')) + '"></i>';
    }).join('');

    var cur = navAll.filter(function (n) { return n.k === key; })[0] || navAll[0];

    return '<aside class="rail">' +
      '<div class="brand">' +
        '<div class="brand-row"><span class="brand-mark">WISH</span>' +
          '<span class="brand-sig"><i></i><i></i><i></i></span></div>' +
        '<div class="brand-sub">硬件设计审阅台 · <b>report</b></div>' +
      '</div>' +
      '<nav class="nav">' +
        '<div class="nav-label">views</div>' + nav +
      '</nav>' +
      '<div class="rail-foot">' +
        '<div class="kv"><span>generator</span><span>' + esc(pick(meta, 'generator', '—')) + '</span></div>' +
        '<div class="kv"><span>seed</span><span>' + esc(pick(meta, 'seed', '—')) + '</span></div>' +
        '<div class="kv"><span>generated</span><span>' + esc(ts(pick(meta, 'generatedAt', ''))) + '</span></div>' +
        '<div class="kv"><span>spec</span><span>' + esc(pick(sp, 'version', '—')) + '</span></div>' +
        '<div class="src">data ← window.__WISH__</div>' +
        '<div class="src" style="border:0;padding-top:2px;color:#3b4757">1–' + navAll.length + ' 切换视图</div>' +
      '</div>' +
    '</aside>' +
    '<div class="main">' +
      '<header class="topbar">' +
        '<div class="tb-title">' +
          '<span class="tb-code">' + cur.code + '</span>' +
          '<span class="tb-name">' + esc(cur.name) + '</span>' +
          '<span class="tb-desc">' + esc(DESCS[key] || '') + '</span>' +
        '</div>' +
        '<div class="tb-right">' +
          sourceBadge(meta) +
          '<div class="mini-gate" aria-hidden="true">' + mini + '</div>' +
          '<span class="rev">rev <b>' + esc(pick(p, 'rev', '—')) + '</b></span>' +
          (key ? '<span class="chip ' + (badge.t || '') + '">' + esc(badge.n) + '</span>' : '') +
        '</div>' +
      '</header>' +
      '<main class="view" id="view">' + renderView(key, param) + '</main>' +
    '</div>';
  }

  /* ---------- 交互 ---------- */
  function copyFallback(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.top = '-999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (e) { /* 静默 */ }
  }

  function copyText(text, btn) {
    function done() {
      if (!btn || btn.dataset.fired) return;
      btn.dataset.fired = '1';
      var old = btn.textContent;
      btn.textContent = '已复制';
      btn.classList.add('done');
      setTimeout(function () {
        btn.textContent = old;
        btn.classList.remove('done');
        delete btn.dataset.fired;
      }, 1400);
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { copyFallback(text); done(); });
    } else {
      copyFallback(text);
      done();
    }
  }

  function currentRoute() {
    var h = (typeof location !== 'undefined' ? location.hash : '') || '';
    var parts = h.replace(/^#\/?/, '').split('/');
    var key = parts[0] || 'overview';
    if (!navItems().filter(function (n) { return n.k === key; }).length) key = 'overview';
    return { key: key, param: parts[1] || '' };
  }

  function paint() {
    var r = currentRoute();
    var root = document.getElementById('root');
    if (!root) return;
    root.innerHTML = shell(r.key, r.param);
    try {
      document.title = 'WISH · ' + (pick(D.project || {}, 'name', '审阅台')) + ' · '
        + (navItems().filter(function (n) { return n.k === r.key; })[0] || navItems()[0]).name;
    } catch (e) { /* 静默 */ }
  }

  function onClick(e) {
    var t = e.target;
    if (!t || typeof t.closest !== 'function') return;
    var nav = t.closest('[data-nav]');
    if (nav) {
      var k = nav.getAttribute('data-nav');
      if (location.hash === '#/' + k) paint(); else location.hash = '#/' + k;
      return;
    }
    var go = t.closest('[data-goto]');
    if (go) {
      location.hash = '#/' + go.getAttribute('data-goto');
      return;
    }
    var cp = t.closest('[data-copy]');
    if (cp) {
      copyText(cp.getAttribute('data-copy') || '', cp);
    }
  }

  function onKey(e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var tag = (e.target && e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return;
    var list = navItems();
    var idx = parseInt(e.key, 10);
    if (idx >= 1 && idx <= list.length) {
      location.hash = '#/' + list[idx - 1].k;
    }
  }

  if (typeof window !== 'undefined') {
    window.__WISH_APP__ = {
      data: D,
      shell: shell,
      views: {
        overview: overview, spec: specView, select: selectView,
        verify: verifyView, review: reviewView, diff: diffView, artifacts: artifactsView
      },
      nav: navItems,
      hasV2: hasV2,
      renderView: renderView,
      route: currentRoute
    };
  }

  if (typeof document !== 'undefined' && document.addEventListener && typeof location !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', paint);
    } else {
      paint();
    }
    window.addEventListener('hashchange', paint);
    document.addEventListener('click', onClick);
    document.addEventListener('keydown', onKey);
  }

})();
