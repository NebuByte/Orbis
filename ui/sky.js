// The sky behind Orbis: a starfield thickest along a diagonal band, with soft nebula clouds in the
// theme's colours. Drawn once per theme and screen size, so it costs nothing per frame. With a span (see
// the sky_span command) it is one sky over every screen, and each screen draws its own part of it: the
// band and the clouds run on from one monitor into the next, in real pixels, whatever each one's scaling.
const skyRgb = hex => { const v = parseInt(hex.slice(1), 16); return `${v >> 16},${v >> 8 & 255},${v & 255}`; };
const skyGlows = new Map();
function skyGlow(rgb) {
  if (skyGlows.has(rgb)) return skyGlows.get(rgb);
  const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d');
  const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, `rgba(${rgb},.9)`); gr.addColorStop(.25, `rgba(${rgb},.45)`); gr.addColorStop(1, `rgba(${rgb},0)`);
  g.fillStyle = gr; g.fillRect(0, 0, 64, 64); skyGlows.set(rgb, c); return c;
}
// span: [x, y, w, h] of this screen, then [x, y, w, h] of the box around all screens (physical pixels)
function drawSky(cv, theme, W0, H0, seed = 20261017, span = null) {
  const dpr = Math.min(1.5, devicePixelRatio || 1), b = cv.getContext('2d'), light = !!theme.light;
  cv.width = Math.round(W0 * dpr); cv.height = Math.round(H0 * dpr);
  // the sky is laid out over W x H; this canvas shows the part at (ox, oy), k CSS pixels to one sky pixel
  const [W, H, k, ox, oy] = span ? [span[6], span[7], W0 / span[2], span[0] - span[4], span[1] - span[5]] : [W0, H0, 1, 0, 0];
  b.setTransform(dpr * k, 0, 0, dpr * k, -dpr * k * ox, -dpr * k * oy); b.clearRect(ox, oy, W0 / k, H0 / k);
  const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const ang = -.42, ca = Math.cos(ang), sa = Math.sin(ang), cx = W / 2, cy = H / 2, len = Math.hypot(W, H);
  b.globalCompositeOperation = light ? 'multiply' : 'screen';
  const clouds = Math.round(8 * Math.sqrt(Math.max(1, W * H / 2.07e6)));   // more sky, more clouds
  for (let i = 0; i < clouds; i++) {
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
