'use strict';
/**
 * Рисование поверх демонстрации (аннотации).
 * Хост рисует — зрители видят то же самое. Штрихи идут по data-каналу
 * screenlink-input сообщениями { t:'ann', ... }, координаты нормализованы (0..1).
 */
(() => {
  const SL = (window.SL = window.SL || {});

  let canvas = null;
  let ctx = null;
  let active = false;
  let tool = 'pen';
  let color = '#ff4d5e';
  let width = 3;
  let drawing = false;
  let points = [];
  let strokes = [];
  let sendFn = () => {};

  function ensure(host) {
    const stage = host ? document.querySelector('#share-room .room-stage') : document.querySelector('#player-stage');
    if (!stage) return null;
    let el = stage.querySelector('canvas.ann');
    if (!el) {
      el = document.createElement('canvas');
      el.className = 'ann';
      el.style.position = 'absolute';
      el.style.inset = '0';
      el.style.width = '100%';
      el.style.height = '100%';
      el.style.zIndex = '6';
      el.style.pointerEvents = 'none';
      stage.appendChild(el);
      const ro = () => {
        const r = stage.getBoundingClientRect();
        el.width = Math.max(1, Math.round(r.width));
        el.height = Math.max(1, Math.round(r.height));
        redraw();
      };
      window.addEventListener('resize', ro);
      setTimeout(ro, 60);
    }
    canvas = el;
    ctx = el.getContext('2d');
    return el;
  }

  function clear() {
    strokes = [];
    redraw();
    sendFn({ t: 'ann', op: 'clear' });
  }

  function redraw() {
    if (!ctx || !canvas) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const s of strokes) drawStroke(s);
    if (points.length) drawStroke({ tool, color, width, pts: points });
  }

  function drawStroke(s) {
    if (!ctx || !canvas) return;
    const W = canvas.width;
    const H = canvas.height;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = s.color || '#ff4d5e';
    ctx.lineWidth = Math.max(1, (Number(s.width) || 3) * (W / 1200));
    ctx.beginPath();
    const pts = s.pts || [];
    if (!pts.length) return;
    if (s.tool === 'rect' && pts.length >= 2) {
      const a = pts[0];
      const b = pts[pts.length - 1];
      ctx.rect(a[0] * W, a[1] * H, (b[0] - a[0]) * W, (b[1] - a[1]) * H);
      ctx.stroke();
      return;
    }
    if (s.tool === 'arrow' && pts.length >= 2) {
      const a = pts[0];
      const b = pts[pts.length - 1];
      const x1 = a[0] * W;
      const y1 = a[1] * H;
      const x2 = b[0] * W;
      const y2 = b[1] * H;
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const head = Math.max(10, ctx.lineWidth * 4);
      ctx.lineTo(x2 - head * Math.cos(ang - 0.4), y2 - head * Math.sin(ang - 0.4));
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - head * Math.cos(ang + 0.4), y2 - head * Math.sin(ang + 0.4));
      ctx.stroke();
      return;
    }
    ctx.moveTo(pts[0][0] * W, pts[0][1] * H);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0] * W, pts[i][1] * H);
    ctx.stroke();
  }

  function pointFromEvent(e) {
    const r = canvas.getBoundingClientRect();
    return [
      Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
      Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)),
    ];
  }

  SL.Ann = {
    /** Включить слой у хоста (isHost=true) или у зрителя. */
    init(opts = {}) {
      sendFn = typeof opts.send === 'function' ? opts.send : () => {};
      const el = ensure(!!opts.host);
      if (!el) return false;
      if (opts.host) {
        el.style.pointerEvents = 'none';
        el.addEventListener('pointerdown', onDown);
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      }
      return true;
    },

    setActive(on) {
      active = !!on;
      if (canvas) {
        canvas.style.pointerEvents = active ? 'auto' : 'none';
        canvas.style.cursor = active ? 'crosshair' : 'default';
      }
      return active;
    },
    get active() {
      return active;
    },
    setTool(name) {
      tool = ['pen', 'arrow', 'rect'].includes(name) ? name : 'pen';
      return tool;
    },
    get tool() {
      return tool;
    },
    setColor(value) {
      color = String(value || '#ff4d5e');
      return color;
    },
    setWidth(value) {
      width = Math.max(1, Math.min(12, Number(value) || 3));
      return width;
    },
    clear,

    /** Приём штриха от хоста (у зрителя). */
    receive(msg) {
      if (!msg || msg.t !== 'ann') return;
      if (msg.op === 'clear') {
        strokes = [];
        redraw();
        return;
      }
      if (Array.isArray(msg.pts) && msg.pts.length) {
        strokes.push({ tool: msg.tool, color: msg.color, width: msg.width, pts: msg.pts });
        if (strokes.length > 400) strokes.shift();
        redraw();
      }
    },

    get count() {
      return strokes.length;
    },
  };

  function onDown(e) {
    if (!active) return;
    e.preventDefault();
    drawing = true;
    points = [pointFromEvent(e)];
  }

  function onMove(e) {
    if (!drawing || !active) return;
    points.push(pointFromEvent(e));
    redraw();
  }

  function onUp() {
    if (!drawing) return;
    drawing = false;
    if (points.length > 1) {
      const stroke = { tool, color, width, pts: points.slice() };
      strokes.push(stroke);
      if (strokes.length > 400) strokes.shift();
      sendFn({ t: 'ann', op: 'stroke', tool, color, width, pts: stroke.pts });
    }
    points = [];
    redraw();
  }
})();
