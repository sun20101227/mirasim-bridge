import { getDoc } from './dom.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export const ICON_PATHS = {
  grid: [
    'M4 4h6.5v6.5H4z',
    'M13.5 4H20v6.5h-6.5z',
    'M4 13.5h6.5V20H4z',
    'M13.5 13.5H20V20h-6.5z',
  ],
  sliders: [
    'M4 6h9',
    'M17 6h3',
    'M15 6a2 2 0 1 0 0 .01',
    'M4 12h3',
    'M11 12h9',
    'M9 12a2 2 0 1 0 0 .01',
    'M4 18h11',
    'M19 18h1',
    'M17 18a2 2 0 1 0 0 .01',
  ],
  cpu: [
    'M7 7h10v10H7z',
    'M10 10h4v4h-4z',
    'M9 3v4M15 3v4M9 17v4M15 17v4M3 9h4M3 15h4M17 9h4M17 15h4',
  ],
  chart: [
    'M4 19.5h16',
    'M7 16V10',
    'M12 16V5.5',
    'M17 16v-3.5',
  ],
  terminal: [
    'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z',
    'M8 9.5 11 12l-3 2.5',
    'M13 14.5h3.5',
  ],
  rocket: [
    'M12 3v12',
    'M7.5 7.5 12 3l4.5 4.5',
    'M5 15.5v2A2.5 2.5 0 0 0 7.5 20h9a2.5 2.5 0 0 0 2.5-2.5v-2',
  ],
  search: [
    'M11 4.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13z',
    'M16 16l4 4',
  ],
  command: [
    'M7.5 7.5v9h9v-9z',
    'M7.5 7.5A2.25 2.25 0 1 1 5.25 9.75H7.5',
    'M16.5 7.5A2.25 2.25 0 1 0 18.75 9.75H16.5',
    'M7.5 16.5A2.25 2.25 0 1 0 5.25 14.25H7.5',
    'M16.5 16.5a2.25 2.25 0 1 1 2.25-2.25H16.5',
  ],
  refresh: [
    'M19.5 12a7.5 7.5 0 1 1-2.1-5.2L19.5 9',
    'M19.5 4.5V9H15',
  ],
  plus: [
    'M12 5v14',
    'M5 12h14',
  ],
  check: [
    'M5 12.5 9.5 17 19 7.5',
  ],
  pause: [
    'M8.5 5.5v13',
    'M15.5 5.5v13',
  ],
  play: [
    'M7.5 5.5 18 12 7.5 18.5z',
  ],
  key: [
    'M14.5 9.5a4 4 0 1 1-5.66 5.66 4 4 0 0 1 5.66-5.66z',
    'M14.5 9.5 20 4',
    'M17.5 6.5 19.5 8.5',
  ],
  copy: [
    'M9 9h9.5v9.5H9z',
    'M5.5 15H4.75A.75.75 0 0 1 4 14.25v-9.5A.75.75 0 0 1 4.75 4h9.5a.75.75 0 0 1 .75.75V5.5',
  ],
  eye: [
    'M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z',
    'M12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
  ],
  'eye-off': [
    'M3.5 3.5 20.5 20.5',
    'M10.6 10.6a2 2 0 0 0 2.8 2.8',
    'M9.4 5.4A9.8 9.8 0 0 1 12 5c6 0 9.5 7 9.5 7a16.8 16.8 0 0 1-3.2 4.2',
    'M6.2 6.3C3.9 8 2.5 12 2.5 12a16.8 16.8 0 0 0 9.5 7c1.4 0 2.7-.3 3.9-.8',
  ],
  download: [
    'M12 4v11',
    'M7.5 10.5 12 15l4.5-4.5',
    'M4.5 18.5h15',
  ],
  'chevron-up-down': [
    'M8.5 9 12 5.5 15.5 9',
    'M8.5 15 12 18.5 15.5 15',
  ],
  'chevron-right': [
    'M9.5 6.5 15 12l-5.5 5.5',
  ],
  sparkles: [
    'M12 3.5 13.8 8.2 18.5 10 13.8 11.8 12 16.5 10.2 11.8 5.5 10 10.2 8.2z',
    'M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z',
  ],
  'shield-alert': [
    'M12 3.5 19 6.5v5.2c0 4.5-3 7.6-7 8.8-4-1.2-7-4.3-7-8.8V6.5z',
    'M12 8.5v4',
    'M12 15.5h.01',
  ],
  user: [
    'M12 11.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z',
    'M5.5 19.5a6.5 6.5 0 0 1 13 0',
  ],
};

export function icon(name, cls = 'ui-icon', size = 16) {
  const doc = getDoc();
  if (!doc) return null;
  const paths = ICON_PATHS[name] || ICON_PATHS['chevron-right'];
  if (typeof doc.createElementNS === 'function') {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (cls) svg.setAttribute('class', cls);
    for (const d of paths) {
      const p = doc.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
    return svg;
  }
  const fallback = doc.createElement('span');
  if (cls) fallback.className = cls;
  if (fallback.setAttribute) fallback.setAttribute('aria-hidden', 'true');
  return fallback;
}
