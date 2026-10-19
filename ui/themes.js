// Orbis's themes: the colours both screens use (the main view and the second-screen companion).
// heat = the warm glow of recently changed folders; file types get hue-shifted shades of acc
const THEMES = {
  ice:      { label: 'Ice',       bg: '#020b1c', bg2: '#0b2d5c', grid: '#0a1c37', web: '169,216,255', acc: '#8fd3ff', lit: '#f4fbff', ink: '#d7e9fb', dim: '#55769a', panel: 'rgba(5,20,44,.86)', line: '#1b3f68', heat: '#ffc46b' },
  stark:    { label: 'Stark',     bg: '#0b0603', bg2: '#4a2408', grid: '#21140a', web: '255,205,150', acc: '#ffb04a', lit: '#fff4e2', ink: '#f3e3cf', dim: '#8d6a48', panel: 'rgba(24,13,5,.86)', line: '#4a2e14', heat: '#ff5a36' },
  matrix:   { label: 'Matrix',    bg: '#010e09', bg2: '#06402a', grid: '#08231a', web: '150,245,205', acc: '#3ef0a5', lit: '#eafff6', ink: '#d2f3e5', dim: '#4c8a70', panel: 'rgba(3,24,16,.86)', line: '#134a35', heat: '#e2ff5c' },
  alert:    { label: 'Red alert', bg: '#100207', bg2: '#4d0a1f', grid: '#260a14', web: '255,170,190', acc: '#ff5470', lit: '#fff0f3', ink: '#f6dbe1', dim: '#97566a', panel: 'rgba(28,5,12,.86)', line: '#521a2b', heat: '#ffcf5c' },
  nebula:   { label: 'Nebula',    bg: '#07041a', bg2: '#2c1666', grid: '#170f36', web: '205,184,255', acc: '#a982ff', lit: '#f6f1ff', ink: '#e2d9ff', dim: '#6d62a0', panel: 'rgba(15,9,40,.86)', line: '#33266a', heat: '#ff7ad9' },
  graphite: { label: 'Graphite',  bg: '#0a0b0d', bg2: '#262a31', grid: '#16181c', web: '210,215,222', acc: '#e6e9ee', lit: '#ffffff', ink: '#e2e5e9', dim: '#6c717b', panel: 'rgba(20,22,26,.88)', line: '#33373f', heat: '#ffb86b' },
  solar:    { label: 'Solar',     bg: '#06121a', bg2: '#0d3b4a', grid: '#0b222c', web: '160,230,230', acc: '#ffd25a', lit: '#fffbe8', ink: '#dcefee', dim: '#5b8a90', panel: 'rgba(6,26,34,.88)', line: '#1d4652', heat: '#ff7b3a' },
  // light but easy on the eyes: an overcast grey-blue, no pure white anywhere
  daylight: { label: 'Daylight',  bg: '#bcc5d1', bg2: '#c9d1dc', grid: '#b0bac6', web: '28,54,90', acc: '#1a58b8', lit: '#0a2142', ink: '#18283c', dim: '#4c5c71', panel: 'rgba(200,209,220,.95)', line: '#9aa7b8', heat: '#b84f00', light: true },
};
