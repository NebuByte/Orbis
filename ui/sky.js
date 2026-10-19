// The sky behind Orbis: a starfield thickest along a diagonal band, with soft nebula clouds in the
// theme's colours. Drawn once per theme and screen size, so it costs nothing per frame. The main screen
// and the other screens each draw their own (a different seed gives each screen its own stars).
const skyRgb = hex => { const v = parseInt(hex.slice(1), 16); return `${v >> 16},${v >> 8 & 255},${v & 255}`; };
const skyGlows = new Map();
function skyGlow(rgb) {
  if (skyGlows.has(rgb)) return skyGlows.get(rgb);
  const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d');
  const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, `rgba(${rgb},.9)`); gr.addColorStop(.25, `rgba(${rgb},.45)`); gr.addColorStop(1, `rgba(${rgb},0)`);
  g.fillStyle = gr; g.fillRect(0, 0, 64, 64); skyGlows.set(rgb, c); return c;
}
function drawSky(cv, theme, W, H, seed = 20261017) {
  const dpr = Math.min(1.5, devicePixelRatio || 1), b = cv.getContext('2d'), light = !!theme.light;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  b.setTransform(dpr, 0, 0, dpr, 0, 0); b.clearRect(0, 0, W, H);
  const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const ang = -.42, ca = Math.cos(ang), sa = Math.sin(ang), cx = W / 2, cy = H / 2, len = Math.hypot(W, H);
  b.globalCompositeOperation = light ? 'multiply' : 'screen';
  for (let i = 0; i < 8; i++) {
    const t = (rnd() - .5) * .95, x = cx + ca * t * len + (rnd() - .5) * W * .1, y = cy + sa * t * len + (rnd() - .5) * H * .22;
    const r = Math.max(W, H) * (.1 + rnd() * .2), col = i % 4 === 3 ? skyRgb(theme.heat) : i % 2 ? theme.web : skyRgb(theme.acc);
    const al = light ? .07 : .045 + rnd() * .045, gr = b.createRadialGradient(x, y, 0, x, y, r);
    gr.addColorStop(0, `rgba(${col},${al})`); gr.addColorStop(.45, `rgba(${col},${al * .45})`); gr.addColorStop(1, `rgba(${col},0)`);
    b.fillStyle = gr; b.fillRect(x - r, y - r, r * 2, r * 2);
  }
  b.globalCompositeOperation = 'source-over';
  const n = Math.round(W * H / 2100), lit = skyRgb(theme.lit), glow = skyGlow(lit);
  for (let i = 0; i < n; i++) {
    let x = rnd() * W, y = rnd() * H;
    if (rnd() < .45) { const t = (rnd() - .5) * 1.1, off = (rnd() + rnd() + rnd() - 1.5) * H * .17; x = cx + ca * t * len - sa * off; y = cy + sa * t * len + ca * off; }
    const big = rnd() < .03, r = big ? .9 + rnd() * .8 : .35 + rnd() * .55, al = (big ? .55 + rnd() * .4 : .1 + rnd() * .42) * (light ? .45 : 1);
    b.fillStyle = `rgba(${rnd() < .7 ? theme.web : lit},${al})`;
    b.beginPath(); b.arc(x, y, r, 0, 6.3); b.fill();
    if (big && !light) { b.globalAlpha = .3; b.drawImage(glow, x - 7, y - 7, 14, 14); b.globalAlpha = 1; }
  }
}
