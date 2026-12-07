// One set of line icons for the whole app: 24 px grid, 2 px stroke, round ends, drawn in the
// current text color. They replace the text symbols (♡ ⌖ ← ✓) the UI used before, which looked
// different on every device.

const PATHS = {
  map: '<path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2Z"/><path d="M9 4v14M15 6v14"/>',
  chart: '<path d="M4 20h16"/><path d="M7 16v-5M12 16V7M17 16v-8"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20c1.4-3.3 4.2-5 7.5-5s6.1 1.7 7.5 5"/>',
  drop: '<path d="M12 3c3.2 4.2 6 7.4 6 11a6 6 0 0 1-12 0c0-3.6 2.8-6.8 6-11Z"/>',
  heart: '<path d="M12 19.5s-7-4.3-7-9.8A4 4 0 0 1 12 7.2a4 4 0 0 1 7 2.5c0 5.5-7 9.8-7 9.8Z"/>',
  back: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  locate: '<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  filters: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  route: '<circle cx="6" cy="18" r="2"/><circle cx="18" cy="6" r="2"/><path d="M8 18h7.5a3 3 0 0 0 0-6h-7a3 3 0 0 1 0-6H16"/>',
  transit: '<rect x="6" y="3" width="12" height="14" rx="3"/><path d="M6 11h12M9 21l1.5-4M15 21l-1.5-4"/>',
  directions: '<path d="m3.5 10.5 17-7-7 17-2.2-7.8-7.8-2.2Z"/>',
  flag: '<path d="M5 21V4M5 4h12l-2.5 4.5L17 13H5"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  minus: '<path d="M6 12h12"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5M12 16.5v.01"/>',
  star: '<path d="m12 3.8 2.5 5.2 5.7.8-4.1 4 1 5.6-5.1-2.7-5.1 2.7 1-5.6-4.1-4 5.7-.8L12 3.8Z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  zoomIn: '<path d="M12 6v12M6 12h12"/>',
  zoomOut: '<path d="M6 12h12"/>',
  // Locate button states: off, found you, and blocked or unavailable.
  locateFixed: '<circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  locateOff: '<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4 4l16 16"/>',
  // The compass arrow; it points up, and the map turns it to keep pointing north.
  north: '<path d="m12 3 6.5 17-6.5-3.8L5.5 20 12 3Z"/>',
} as const;

export type IconName = keyof typeof PATHS;

/** An inline SVG icon. Decorative: the button or text next to it carries the meaning. */
export function icon(name: IconName, options: { size?: number; filled?: boolean } = {}) {
  const { size = 18, filled = false } = options;
  return `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="${filled ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${PATHS[name]}</svg>`;
}
