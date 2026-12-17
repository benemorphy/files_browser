/* KG viewer: JSON-LD knowledge graph in the right sidebar.
   Interaction model follows blitzarx1/egui_graphs: force layout, pan/zoom, hover tooltip, node drag. */
(function(){
  'use strict';
  var canvas, wrap, tip, panel, statsEl, resizer, workspace;
  var ctx = null, dpr = 1, W = 100, H = 100;
  var nodes = [], edges = [], byId = {};
  var view = { k: 1, tx: 0, ty: 0 };
  var alpha = 0, alphaMin = 0.004, alphaDecay = 0.985;
  var hover = null, selected = null, dragNode = null, panning = null;
  var raf = 0;
  var lastExt = null, lastText = null, fitPending = false;
  var PALETTE = ['#e94560','#38bdf8','#f59e0b','#34d399','#a78bfa','#f472b6','#22d3ee','#fb923c','#4ade80','#94a3b8'];

  function q(id){ return document.getElementById(id); }
  function esc(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
  function localName(v){
    if(v === null || v === undefined) return '';
    var s = String(v).trim();
    if(!s) return s;
    if(s.indexOf('_:') === 0) return s;
    var i = s.lastIndexOf('#');
    if(i >= 0 && i < s.length - 1) return s.slice(i + 1);
    i = s.lastIndexOf('/');
    if(i >= 0 && i < s.length - 1) return s.slice(i + 1);
    i = s.lastIndexOf(':');
    if(i >= 0 && i < s.length - 1) return s.slice(i + 1);
    return s;
  }
  function prettyKey(k){
    return (k.indexOf(':') >= 0 || k.indexOf('/') >= 0) ? localName(k) : k;
  }
  function hashColor(s){
    var h = 0;
    for(var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return PALETTE[Math.abs(h) % PALETTE.length];
  }

  // ---------- JSON-LD -> graph ----------
  function emptyGraph(){ return { nodes: [], edges: [] }; }

  function parseJsonLd(text){
    var doc = JSON.parse(text);
    var terms = {}, bnode = 0;
    var byIdTemp = {}, order = [], outEdges = [], edgeKeys = {};

    function addCtx(c){
      if(!c) return;
      if(Array.isArray(c)){ c.forEach(addCtx); return; }
      if(typeof c !== 'object') return;
      Object.keys(c).forEach(function(k){
        if(k === '@vocab'){ terms['@vocab'] = c[k]; return; }
        if(k.charAt(0) === '@') return;
        var v = c[k];
        if(typeof v === 'string') terms[k] = { id: v, type: '' };
        else if(v && typeof v === 'object'){
          if(v['@reverse']) terms[k] = { id: v['@reverse'], type: '@reverse' };
          else terms[k] = { id: v['@id'] || k, type: v['@type'] || '' };
        }
      });
    }
    function ctxOf(obj){
      if(obj && typeof obj === 'object' && obj['@context']) addCtx(obj['@context']);
    }
    function expand(v){
      if(typeof v !== 'string') return v;
      if(v.indexOf('_:') === 0 || /^[a-z][a-z0-9+.-]*:\/\//i.test(v) || v.indexOf('urn:') === 0 || v.indexOf('mailto:') === 0) return v;
      var c = v.indexOf(':');
      if(c > 0){
        var p = v.slice(0, c), r = v.slice(c + 1);
        if(terms[p] && terms[p].id) return terms[p].id + r;
      }
      if(terms['@vocab']) return terms['@vocab'] + v;
      return v;
    }
    function ensureNode(id){
      if(!byIdTemp[id]){
        byIdTemp[id] = { id: id, label: '', types: [], props: [], defined: false, external: true, deg: 0 };
        order.push(id);
      }
      return byIdTemp[id];
    }
    function addProp(node, key, val){
      node.props.push([prettyKey(key), val]);
    }
    function addEdge(srcNode, tgtId, label){
      if(!tgtId) return;
      var key = srcNode.id + '\u0001' + tgtId + '\u0001' + label;
      if(edgeKeys[key]) return;
      edgeKeys[key] = true;
      var t = ensureNode(tgtId);
      var s = ensureNode(srcNode.id);
      outEdges.push({ source: srcNode.id, target: tgtId, label: label });
      s.deg++; t.deg++;
    }

    function handleValue(node, key, val, ttype){
      if(val === null || val === undefined) return;
      if(Array.isArray(val)){ val.forEach(function(v){ handleValue(node, key, v, ttype); }); return; }
      var t = typeof val;
      if(t === 'string' || t === 'number' || t === 'boolean'){
        if(ttype === '@id' || ttype === '@vocab') addEdge(node, expand(String(val)), prettyKey(key));
        else addProp(node, key, val);
        return;
      }
      if(t === 'object'){
        if('@value' in val){ addProp(node, key, val['@value']); return; }
        if('@list' in val){ handleValue(node, key, val['@list'], ttype); return; }
        if(val['@id']){
          var extra = Object.keys(val).filter(function(k){ return k !== '@id' && k !== '@type' && k !== '@context'; });
          if(extra.length === 0){ addEdge(node, expand(val['@id']), prettyKey(key)); return; }
        }
        var child = processNode(val, null);
        addEdge(node, child.id, prettyKey(key));
      }
    }

    function processNode(obj, forcedId){
      ctxOf(obj);
      var id = obj['@id'] ? expand(obj['@id']) : (forcedId || ('_:b' + (bnode++)));
      var node = ensureNode(id);
      node.defined = true;
      node.external = false;
      if(obj['@type']){
        var ts = Array.isArray(obj['@type']) ? obj['@type'] : [obj['@type']];
        ts.forEach(function(t){
          var s = localName(expand(String(t)));
          if(s && node.types.indexOf(s) < 0) node.types.push(s);
        });
      }
      Object.keys(obj).forEach(function(k){
        if(k === '@context' || k === '@graph' || k === '@id' || k === '@type') return;
        if(k === '@reverse'){
          var rev = obj[k] || {};
          Object.keys(rev).forEach(function(rk){
            var rv = rev[rk];
            var arr = Array.isArray(rv) ? rv : [rv];
            arr.forEach(function(item){
              var rid = (item && typeof item === 'object') ? item['@id'] : item;
              if(rid) addEdge(ensureNode(expand(String(rid))), id, prettyKey(rk));
            });
          });
          return;
        }
        var term = terms[k] || { id: k, type: '' };
        handleValue(node, k, obj[k], term.type || '');
      });
      return node;
    }

    var raw = [];
    (function collect(o){
      if(Array.isArray(o)){ o.forEach(collect); return; }
      if(!o || typeof o !== 'object') return;
      if(Array.isArray(o['@graph'])){
        var others = Object.keys(o).filter(function(k){ return k !== '@context' && k !== '@graph'; });
        if(others.length > 0) raw.push(o);
        o['@graph'].forEach(collect);
      } else if(Object.keys(o).length > 0){
        raw.push(o);
      }
    })(doc);
    raw.forEach(function(o){
      if(o && typeof o === 'object' && !Array.isArray(o)) processNode(o, null);
    });

    var outNodes = order.map(function(id){ return byIdTemp[id]; });
    var lblPrefs = ['name','label','title','preflabel','text'];
    outNodes.forEach(function(n){
      var lbl = '';
      for(var i = 0; i < n.props.length; i++){
        var k = String(n.props[i][0]).toLowerCase();
        if(lblPrefs.indexOf(k) >= 0 && typeof n.props[i][1] === 'string' && n.props[i][1].trim()){ lbl = n.props[i][1]; break; }
      }
      if(!lbl){
        for(var j = 0; j < n.props.length; j++){
          if(typeof n.props[j][1] === 'string' && n.props[j][1].trim()){ lbl = n.props[j][1]; break; }
        }
      }
      if(!lbl) lbl = localName(n.id);
      n.label = String(lbl).slice(0, 80);
      n.color = hashColor(n.types.length ? n.types[0] : n.id);
    });
    return { nodes: outNodes, edges: outEdges };
  }

  // ---------- layout / simulation ----------
  function layoutInit(){
    var n = nodes.length;
    var R = Math.max(60, Math.sqrt(n) * 55);
    for(var i = 0; i < n; i++){
      var nd = nodes[i];
      var a = (n > 1 ? (i / n) : 0) * Math.PI * 2;
      var jitter = 0.65 + 0.35 * (((i * 7919) % 100) / 100);
      nd.x = Math.cos(a) * R * jitter;
      nd.y = Math.sin(a) * R * jitter;
      nd.vx = 0; nd.vy = 0;
      nd.r = 7 + Math.min(11, nd.deg * 1.2);
    }
  }

  function tick(){
    var n = nodes.length, i, j;
    for(i = 0; i < n; i++){
      var a = nodes[i];
      for(j = i + 1; j < n; j++){
        var b = nodes[j];
        var dx = b.x - a.x, dy = b.y - a.y;
        var d2 = dx * dx + dy * dy;
        if(d2 < 1){ dx = (Math.random() - 0.5); dy = (Math.random() - 0.5); d2 = dx * dx + dy * dy + 1; }
        var d = Math.sqrt(d2);
        var f = Math.min(8, 2600 / d2);
        var fx = dx / d * f, fy = dy / d * f;
        a.vx -= fx; a.vy -= fy; b.vx += fx; b.vy += fy;
      }
    }
    for(var e = 0; e < edges.length; e++){
      var ed = edges[e], s = byId[ed.source], t = byId[ed.target];
      if(!s || !t) continue;
      var ex = t.x - s.x, ey = t.y - s.y;
      var dist = Math.sqrt(ex * ex + ey * ey) || 0.01;
      var f2 = (dist - 110) * 0.015;
      var fx2 = ex / dist * f2, fy2 = ey / dist * f2;
      s.vx += fx2; s.vy += fy2; t.vx -= fx2; t.vy -= fy2;
    }
    for(i = 0; i < n; i++){
      var nd = nodes[i];
      if(nd === dragNode){ nd.vx = 0; nd.vy = 0; continue; }
      nd.vx += -nd.x * 0.012;
      nd.vy += -nd.y * 0.012;
      var sp = Math.sqrt(nd.vx * nd.vx + nd.vy * nd.vy);
      if(sp > 12){ nd.vx = nd.vx / sp * 12; nd.vy = nd.vy / sp * 12; }
      nd.vx *= 0.72; nd.vy *= 0.72;
      nd.x += nd.vx; nd.y += nd.vy;
    }
    alpha *= alphaDecay;
  }

  // ---------- view / drawing ----------
  function resize(){
    if(!canvas || !wrap) return;
    var r = wrap.getBoundingClientRect();
    W = Math.max(60, Math.round(r.width));
    H = Math.max(60, Math.round(r.height));
    dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(W * dpr));
    canvas.height = Math.max(1, Math.round(H * dpr));
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function centerView(){
    view.k = 1; view.tx = W / 2; view.ty = H / 2;
  }
  function fitView(){
    if(!nodes.length){ centerView(); return; }
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    nodes.forEach(function(n){
      if(n.x < minX) minX = n.x; if(n.x > maxX) maxX = n.x;
      if(n.y < minY) minY = n.y; if(n.y > maxY) maxY = n.y;
    });
    var w = Math.max(1, maxX - minX), h = Math.max(1, maxY - minY);
    var pad = 60;
    var k = Math.min((W - pad) / w, (H - pad) / h, 2.2);
    if(!isFinite(k) || k <= 0) k = 1;
    view.k = Math.max(0.15, Math.min(3, k));
    view.tx = W / 2 - (minX + maxX) / 2 * view.k;
    view.ty = H / 2 - (minY + maxY) / 2 * view.k;
  }

  function draw(){
    if(!ctx) return;
    ctx.clearRect(0, 0, W, H);
    var k = view.k, tx = view.tx, ty = view.ty;
    var hl = selected || hover;
    var neigh = {};
    if(hl){
      neigh[hl.id] = true;
      edges.forEach(function(e){
        if(e.source === hl.id) neigh[e.target] = true;
        if(e.target === hl.id) neigh[e.source] = true;
      });
    }
    // edges
    for(var i = 0; i < edges.length; i++){
      var e = edges[i], s = byId[e.source], t = byId[e.target];
      if(!s || !t) continue;
      var x1 = s.x * k + tx, y1 = s.y * k + ty;
      var x2 = t.x * k + tx, y2 = t.y * k + ty;
      var active = hl && (e.source === hl.id || e.target === hl.id);
      var dim = hl && !active;
      ctx.strokeStyle = active ? '#f8fafc' : (dim ? 'rgba(100,116,139,0.25)' : 'rgba(148,163,184,0.45)');
      ctx.lineWidth = active ? 1.8 : 1;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      var ang = Math.atan2(y2 - y1, x2 - x1);
      var tr = Math.max(5, t.r * k);
      var xe = x2 - Math.cos(ang) * (tr + 2), ye = y2 - Math.sin(ang) * (tr + 2);
      if(Math.sqrt((x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1)) > tr + 3) ctx.lineTo(xe, ye); else ctx.lineTo(x2, y2);
      ctx.stroke();
      if(active || edges.length <= 50){
        var mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
        ctx.fillStyle = active ? '#f8fafc' : 'rgba(148,163,184,0.85)';
        ctx.font = '10px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(e.label, mx, my - 2);
      }
    }
    // nodes
    for(var j = 0; j < nodes.length; j++){
      var n = nodes[j];
      var nx = n.x * k + tx, ny = n.y * k + ty;
      var r = Math.max(4, n.r * k);
      var isDim = hl && !neigh[n.id];
      ctx.beginPath();
      ctx.arc(nx, ny, r, 0, Math.PI * 2);
      ctx.fillStyle = isDim ? 'rgba(71,85,105,0.45)' : n.color;
      ctx.fill();
      if(n === selected){
        ctx.lineWidth = 2.5; ctx.strokeStyle = '#ffffff'; ctx.stroke();
      } else if(n === hover){
        ctx.lineWidth = 1.5; ctx.strokeStyle = '#f8fafc'; ctx.stroke();
      }
      if(!isDim){
        ctx.fillStyle = '#e2e8f0';
        ctx.font = '12px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'alphabetic';
        var lbl = n.label;
        if(lbl.length > 18) lbl = lbl.slice(0, 17) + '…';
        ctx.fillText(lbl, nx, ny - r - 4);
      }
    }
  }

  function reheat(a){
    alpha = a || 1;
    if(document.hidden){ fitView(); draw(); return; }
    if(!raf) raf = requestAnimationFrame(frame);
  }
  function frame(){
    raf = 0;
    if(alpha > alphaMin){ tick(); draw(); raf = requestAnimationFrame(frame); }
    else { fitView(); draw(); }
  }

  // ---------- hit test / pointer ----------
  function hitTest(mx, my){
    var k = view.k, tx = view.tx, ty = view.ty;
    var best = null, bestD = Infinity;
    for(var i = nodes.length - 1; i >= 0; i--){
      var n = nodes[i];
      var x = n.x * k + tx, y = n.y * k + ty;
      var r = Math.max(5, n.r * k) + 4;
      var dx = mx - x, dy = my - y;
      var d = Math.sqrt(dx * dx + dy * dy);
      if(d <= r && d < bestD){ best = n; bestD = d; }
    }
    return best;
  }
  function pos(e){
    var r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  function onDown(e){
    if(e.button !== 0) return;
    var p = pos(e);
    var hit = hitTest(p.x, p.y);
    if(hit){
      dragNode = hit;
      try { canvas.setPointerCapture(e.pointerId); } catch(_){}
      reheat(0.6);
    } else {
      panning = { mx: p.x, my: p.y, tx: view.tx, ty: view.ty };
    }
    e.preventDefault();
  }
  function onMove(e){
    var p = pos(e);
    if(dragNode){
      dragNode.x = (p.x - view.tx) / view.k;
      dragNode.y = (p.y - view.ty) / view.k;
      reheat(0.5);
      return;
    }
    if(panning){
      view.tx = panning.tx + (p.x - panning.mx);
      view.ty = panning.ty + (p.y - panning.my);
      draw();
      return;
    }
    var hit = hitTest(p.x, p.y);
    if(hit !== hover){
      hover = hit;
      if(hit) showTip(hit, p.x, p.y);
      else if(selected) showTip(selected, p.x, p.y);
      else hideTip();
      draw();
    } else if(hover){
      moveTip(p.x, p.y);
    }
  }
  function onUp(e){
    if(dragNode){ dragNode = null; }
    panning = null;
  }
  function onClick(e){
    var p = pos(e);
    var hit = hitTest(p.x, p.y);
    if(hit){ selected = hit; showTip(hit, p.x, p.y); }
    else { selected = null; if(!hover) hideTip(); }
    draw();
  }
  function onWheel(e){
    e.preventDefault();
    var p = pos(e);
    var f = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    var k2 = Math.min(6, Math.max(0.12, view.k * f));
    f = k2 / view.k;
    view.tx = p.x - (p.x - view.tx) * f;
    view.ty = p.y - (p.y - view.ty) * f;
    view.k = k2;
    draw();
  }

  // ---------- tooltip ----------
  function showTip(node, mx, my){
    if(!tip) return;
    var rows = [], count = 0;
    for(var i = 0; i < node.props.length; i++){
      var k = node.props[i][0], v = node.props[i][1];
      var vs = (typeof v === 'string') ? v : JSON.stringify(v);
      if(vs === undefined) vs = String(v);
      if(vs.length > 400) vs = vs.slice(0, 400) + '…';
      rows.push('<tr><th>' + esc(k) + '</th><td>' + esc(vs) + '</td></tr>');
      count++;
      if(count >= 28){ rows.push('<tr><td colspan="2">… 还有 ' + (node.props.length - count) + ' 项</td></tr>'); break; }
    }
    var h = '<div class="kg-tt-title">' + esc(node.label || node.id) + '</div>';
    h += '<div class="kg-tt-id">' + esc(node.id) + '</div>';
    if(node.types.length){
      h += '<div class="kg-tt-badges">' + node.types.map(function(t){ return '<span class="kg-badge">' + esc(t) + '</span>'; }).join('') + '</div>';
    }
    if(rows.length) h += '<table class="kg-tt-tbl">' + rows.join('') + '</table>';
    else h += '<div class="kg-tt-empty">（没有直接字面字段）</div>';
    tip.innerHTML = h;
    tip.style.display = 'block';
    moveTip(mx, my);
  }
  function moveTip(mx, my){
    if(!tip || tip.style.display === 'none') return;
    var tw = tip.offsetWidth || 200, th = tip.offsetHeight || 80;
    var x = mx + 16, y = my + 16;
    if(x + tw > W - 4) x = Math.max(4, mx - tw - 12);
    if(y + th > H - 4) y = Math.max(4, H - th - 4);
    tip.style.left = x + 'px';
    tip.style.top = y + 'px';
  }
  function hideTip(){
    if(tip){ tip.style.display = 'none'; tip.innerHTML = ''; }
  }

  // ---------- load / show / hide ----------
  function clearGraph(){
    nodes = []; edges = []; byId = {}; hover = null; selected = null;
    if(raf){ cancelAnimationFrame(raf); raf = 0; }
  }
  function loadText(text){
    clearGraph();
    if(!text || !text.trim()){ if(statsEl) statsEl.textContent = '空文件'; return; }
    var g;
    try { g = parseJsonLd(text); }
    catch(e){
      if(statsEl) statsEl.textContent = 'JSON 解析失败';
      if(tip){ tip.style.display = 'block'; tip.innerHTML = '<div class="kg-tt-title" style="color:#f87171">JSON-LD 解析失败</div><div class="kg-tt-id">' + esc(e.message || e) + '</div>'; }
      draw();
      return;
    }
    nodes = g.nodes; edges = g.edges; byId = {};
    nodes.forEach(function(n){ byId[n.id] = n; });
    resize();
    centerView();
    layoutInit();
    for(var i = 0; i < 140; i++){ tick(); } // pre-settle for a readable first frame
    alpha = 1;
    fitView(); draw(); // 立刻画出首帧（后台标签页 rAF 被暂停时也能看到图）
    reheat(1);
    if(statsEl) statsEl.textContent = nodes.length + ' 节点 · ' + edges.length + ' 关系';
    hideTip();
  }

  function show(on){
    if(!panel) return;
    panel.style.display = on ? 'flex' : 'none';
    if(resizer) resizer.style.display = on ? 'block' : 'none';
    if(workspace) workspace.classList.toggle('kg-open', !!on);
    if(on){ resize(); draw(); }
  }

  function onFile(ext, text){
    if(!canvas) init();
    if(ext !== 'jsonld'){
      if(lastExt === 'jsonld'){ show(false); clearGraph(); lastExt = ext; lastText = null; }
      return;
    }
    show(true);
    if(typeof text !== 'string') text = '';
    if(ext === lastExt && text === lastText) return;
    lastExt = ext; lastText = text;
    loadText(text);
  }
  function onFileReset(){ lastExt = null; lastText = null; }

  function init(){
    canvas = q('kg-canvas'); wrap = q('kg-canvas-wrap'); tip = q('kg-tip');
    panel = q('kg-panel'); statsEl = q('kg-stats'); resizer = q('resizer3'); workspace = q('workspace');
    if(!canvas || !panel) return;
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('click', onClick);
    canvas.addEventListener('dblclick', function(e){ e.preventDefault(); layoutInit(); centerView(); reheat(1); });
    var rb = q('kg-reset'); if(rb) rb.addEventListener('click', function(){ layoutInit(); centerView(); reheat(1); });
    var cb = q('kg-close'); if(cb) cb.addEventListener('click', function(){ show(false); selected = null; hideTip(); });
    try {
      new ResizeObserver(function(){ if(panel.style.display !== 'none'){ resize(); draw(); } }).observe(wrap);
    } catch(_){}
    // resizer between preview and panel
    if(resizer && panel && workspace){
      var dragging = false, startX = 0, startW = 0;
      resizer.addEventListener('mousedown', function(e){
        dragging = true; startX = e.clientX; startW = panel.getBoundingClientRect().width;
        resizer.classList.add('dragging'); e.preventDefault();
      });
      document.addEventListener('mousemove', function(e){
        if(!dragging) return;
        var w = startW - (e.clientX - startX);
        w = Math.max(220, Math.min(w, workspace.getBoundingClientRect().width * 0.7));
        panel.style.width = w + 'px';
        resize(); draw();
      });
      document.addEventListener('mouseup', function(){
        if(dragging){ dragging = false; resizer.classList.remove('dragging'); }
      });
    }
  }

  window.KG = {
    init: init,
    onFile: onFile,
    reset: onFileReset,
    hide: function(){ show(false); clearGraph(); lastExt = null; lastText = null; }
  };
  init();
  document.addEventListener('DOMContentLoaded', function(){ if(!canvas) init(); });
  document.addEventListener('visibilitychange', function(){
    if(!document.hidden && canvas && nodes.length){ resize(); draw(); reheat(0.6); }
  });
})();
