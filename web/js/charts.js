// Small, dependency-free SVG chart components for the design system.
// Each returns markup (or wires interaction on an element). Colours come from CSS variables.

const f1 = (n) => Math.round(n * 10) / 10;
let uid = 0;
const nextId = (p) => `${p}${++uid}`;

/** Large progress ring: dotted track, gradient arc, tick ring, end knob. pct 0..1 (can exceed 1). */
export function ring({ pct = 0, size = 248, stroke = 14, label = '', value = '', sub = '', foot = '' }) {
  const r = (size - stroke) / 2 - 14; const c = size / 2; const C = 2 * Math.PI * r;
  const p = Math.max(0, Math.min(pct, 1)); const g = nextId('rg');
  const a = p * 2 * Math.PI - Math.PI / 2; const kx = c + r * Math.cos(a); const ky = c + r * Math.sin(a);
  const ticks = Array.from({ length: 60 }, (_, i) => {
    const t = (i / 60) * 2 * Math.PI - Math.PI / 2; const r1 = r + stroke / 2 + 7; const r2 = r1 + (i % 5 ? 3 : 6);
    return `<line x1="${f1(c + r1 * Math.cos(t))}" y1="${f1(c + r1 * Math.sin(t))}" x2="${f1(c + r2 * Math.cos(t))}" y2="${f1(c + r2 * Math.sin(t))}" class="${i / 60 <= p ? 'tick on' : 'tick'}"/>`;
  }).join('');
  return `<div class="ring" style="--size:${size}px">
    <svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" role="img" aria-label="${label}">
      <defs><linearGradient id="${g}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="var(--accent-2)"/><stop offset="1" stop-color="var(--accent)"/></linearGradient></defs>
      <g class="ticks">${ticks}</g>
      <circle cx="${c}" cy="${c}" r="${r}" class="ring-track" stroke-width="${stroke}"/>
      <circle cx="${c}" cy="${c}" r="${r}" class="ring-arc" stroke="url(#${g})" stroke-width="${stroke}"
        stroke-dasharray="${f1(C)}" stroke-dashoffset="${f1(C * (1 - p))}" style="--len:${f1(C)}" transform="rotate(-90 ${c} ${c})"/>
      ${p > 0.01 ? `<circle cx="${f1(kx)}" cy="${f1(ky)}" r="${stroke / 2 + 3}" class="ring-knob"/>` : ''}
    </svg>
    <div class="ring-center"><span class="ring-kicker">${label}</span><strong class="ring-value">${value}</strong><span class="ring-sub">${sub}</span>${foot}</div>
  </div>`;
}

/** Small ring used in the week strip. */
export function miniRing(pct, size = 38, stroke = 3) {
  const r = (size - stroke) / 2; const C = 2 * Math.PI * r; const p = Math.max(0, Math.min(pct, 1));
  return `<svg class="mini-ring" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" aria-hidden="true">
    <circle cx="${size / 2}" cy="${size / 2}" r="${r}" class="mr-track" stroke-width="${stroke}"/>
    ${p > 0 ? `<circle cx="${size / 2}" cy="${size / 2}" r="${r}" class="mr-arc" stroke-width="${stroke}" stroke-dasharray="${f1(C)}" stroke-dashoffset="${f1(C * (1 - p))}" transform="rotate(-90 ${size / 2} ${size / 2})"/>` : ''}
  </svg>`;
}

/** Smooth area chart with a touch/hover crosshair. points: [{ x: label, y: number, tip: html }] */
export function areaChart(el, points, { height = 150, yLabel = (v) => String(v) } = {}) {
  const W = 340; const H = height; const P = { l: 6, r: 6, t: 14, b: 22 };
  const max = Math.max(1, ...points.map((p) => p.y));
  const X = (i) => P.l + (i * (W - P.l - P.r)) / Math.max(1, points.length - 1);
  const Y = (v) => P.t + (1 - v / max) * (H - P.t - P.b);
  const pts = points.map((p, i) => [X(i), Y(p.y)]);
  // monotone cubic smoothing (no overshoot below zero)
  let d = `M${f1(pts[0][0])},${f1(pts[0][1])}`;
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1]; const [x1, y1] = pts[i]; const mx = (x0 + x1) / 2;
    d += ` C${f1(mx)},${f1(y0)} ${f1(mx)},${f1(y1)} ${f1(x1)},${f1(y1)}`;
  }
  const g = nextId('ag');
  const grid = [0.25, 0.5, 0.75, 1].map((t) => `<line x1="${P.l}" x2="${W - P.r}" y1="${f1(Y(max * t))}" y2="${f1(Y(max * t))}" class="grid"/>`).join('');
  const labels = points.map((p, i) => (p.showX ? `<text x="${f1(X(i))}" y="${H - 6}" class="axis" text-anchor="middle">${p.x}</text>` : '')).join('');
  el.innerHTML = `<div class="chart">
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="area" role="img" aria-label="Chart">
      <defs><linearGradient id="${g}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--accent)" stop-opacity=".32"/><stop offset="1" stop-color="var(--accent)" stop-opacity="0"/></linearGradient></defs>
      ${grid}
      <path d="${d} L${f1(pts.at(-1)[0])},${H - P.b} L${f1(pts[0][0])},${H - P.b} Z" fill="url(#${g})"/>
      <path d="${d}" class="line"/>
      <line class="cross" x1="0" x2="0" y1="${P.t}" y2="${H - P.b}" style="opacity:0"/>
      <circle class="dot" r="4" cx="0" cy="0" style="opacity:0"/>
      ${labels}
    </svg>
    <div class="tip" hidden></div></div>`;
  const svg = el.querySelector('svg'); const tip = el.querySelector('.tip'); const cross = el.querySelector('.cross'); const dot = el.querySelector('.dot');
  const show = (clientX) => {
    const b = svg.getBoundingClientRect(); const x = ((clientX - b.left) / b.width) * W;
    let i = Math.round(((x - P.l) / (W - P.l - P.r)) * (points.length - 1)); i = Math.max(0, Math.min(points.length - 1, i));
    const [px, py] = pts[i];
    cross.setAttribute('x1', px); cross.setAttribute('x2', px); cross.style.opacity = 1;
    dot.setAttribute('cx', px); dot.setAttribute('cy', py); dot.style.opacity = 1;
    tip.hidden = false; tip.innerHTML = points[i].tip || `${points[i].x}: ${yLabel(points[i].y)}`;
    const left = (px / W) * b.width; tip.style.left = `${Math.max(8, Math.min(b.width - tip.offsetWidth - 8, left - tip.offsetWidth / 2))}px`;
  };
  const hide = () => { tip.hidden = true; cross.style.opacity = 0; dot.style.opacity = 0; };
  svg.addEventListener('pointermove', (e) => show(e.clientX));
  svg.addEventListener('pointerdown', (e) => show(e.clientX));
  svg.addEventListener('pointerleave', hide);
}

/**
 * Capsule bars. items: [{ label, value, tip, hi, valueLabel }]
 * onPick(i): tapping a bar drills in (bars show a value on top and a "drillable" affordance).
 */
export function bars(el, items, { height = 150, fmt = (v) => String(v), onPick = null, showValues = false } = {}) {
  const max = Math.max(1, ...items.map((i) => i.value));
  el.innerHTML = `<div class="bars2 ${onPick ? 'pickable' : ''} ${showValues ? 'valued' : ''} ${items.length > 8 ? 'dense' : ''}" style="--h:${height}px" role="${onPick ? 'group' : 'img'}" aria-label="Bar chart">
    ${items.map((it, i) => `<button type="button" class="b2 ${it.hi ? 'hi' : ''} ${it.value ? '' : 'zero'}" data-i="${i}" style="--v:${Math.max(it.value ? 0.06 : 0.035, it.value / max)};--d:${i}"
      ${onPick ? `aria-label="${String(it.aria || it.label).replace(/"/g, '')}: ${fmt(it.value)}. Open"` : ''} ${onPick && it.disabled ? 'disabled' : ''}>
      ${showValues ? `<span class="b2-val">${it.value ? (it.valueLabel ?? fmt(it.value)) : ''}</span>` : ''}
      <span class="b2-bar"></span><span class="b2-label">${it.label}</span></button>`).join('')}
    <div class="tip" hidden></div></div>`;
  const tip = el.querySelector('.tip'); const wrap = el.querySelector('.bars2');
  const show = (b) => {
    el.querySelectorAll('.b2.sel').forEach((x) => x.classList.remove('sel')); b.classList.add('sel');
    const it = items[+b.dataset.i]; tip.hidden = false; tip.innerHTML = it.tip || `${it.label}: ${fmt(it.value)}`;
    const r = b.getBoundingClientRect(); const w = wrap.getBoundingClientRect();
    tip.style.left = `${Math.max(4, Math.min(w.width - tip.offsetWidth - 4, r.left - w.left + r.width / 2 - tip.offsetWidth / 2))}px`;
  };
  el.querySelectorAll('.b2').forEach((b) => {
    b.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') show(b); });
    b.addEventListener('click', () => {
      if (onPick) { b.classList.add('picked'); setTimeout(() => onPick(+b.dataset.i), 140); } else show(b);
    });
  });
  wrap.addEventListener('pointerleave', () => { tip.hidden = true; el.querySelectorAll('.b2.sel').forEach((x) => x.classList.remove('sel')); });
}

/** Calendar heatmap: columns = weeks, rows = Mon..Sun. cells: [{ date, value, tip }] (chronological, starting on a Monday). */
export function heatmap(cells, { max = null } = {}) {
  const m = max || Math.max(1, ...cells.map((c) => c.value || 0));
  const lvl = (v) => (v == null ? 'na' : v === 0 ? 'l0' : `l${Math.min(4, Math.ceil((v / m) * 4))}`);
  const weeks = []; for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return `<div class="heat" role="img" aria-label="Bottles per day">
    <div class="heat-days"><span>M</span><span></span><span>W</span><span></span><span>F</span><span></span><span>S</span></div>
    <div class="heat-grid" style="--cols:${weeks.length}">${weeks.map((w) => `<div class="heat-col">${w.map((c) => `<span class="hc ${lvl(c.value)}" title="${c.tip || ''}"></span>`).join('')}</div>`).join('')}</div>
  </div>`;
}

/** Funnel: stages [{ label, value }] drawn as tapering bars with step conversion. */
export function funnel(stages) {
  const top = Math.max(1, stages[0].value || 0);
  return `<div class="funnel">${stages.map((s, i) => {
    const prev = i ? stages[i - 1].value : null;
    const rate = prev ? `${Math.round((s.value / prev) * 100)}%` : '';
    return `<div class="fn-row"><span class="fn-label">${s.label}</span>
      <span class="fn-track"><span class="fn-bar" style="--w:${s.value == null ? 0 : Math.max(0.02, s.value / top)};--d:${i}"></span></span>
      <span class="fn-val">${s.value ?? '—'}</span><span class="fn-rate">${rate}</span></div>`;
  }).join('')}</div>`;
}

/** Segmented capsules (streak / consistency). values: array of 0..1 */
export function capsules(values) {
  return `<div class="caps">${values.map((v, i) => `<span class="cap ${v >= 1 ? 'full' : v > 0 ? 'part' : ''}" style="--v:${Math.min(1, v)};--d:${i}"></span>`).join('')}</div>`;
}

/** Tiny sparkline for insight cards. */
export function spark(values, { w = 92, h = 28 } = {}) {
  if (values.length < 2) return '';
  const max = Math.max(1, ...values); const X = (i) => (i * w) / (values.length - 1); const Y = (v) => h - 2 - (v / max) * (h - 4);
  const d = values.map((v, i) => `${i ? 'L' : 'M'}${f1(X(i))},${f1(Y(v))}`).join(' ');
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true"><path d="${d}"/><circle cx="${f1(X(values.length - 1))}" cy="${f1(Y(values.at(-1)))}" r="2.5"/></svg>`;
}
