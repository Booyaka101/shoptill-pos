import type { JSX } from 'preact';

const base = {
  width: 15,
  height: 15,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': 1.5,
  'stroke-linecap': 'round' as const,
  'stroke-linejoin': 'round' as const,
  'aria-hidden': true as const,
};

export function BrandMark({ size = 16 }: { size?: number }) {
  return (
    <svg class="brand-mark" width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="0.75" y="0.75" width="14.5" height="14.5" rx="2" stroke="currentColor" stroke-width="1.25" />
      <rect x="3" y="3" width="5.5" height="5.5" rx="0.75" fill="var(--accent)" />
      <line x1="10.25" y1="3.5" x2="13" y2="3.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="square" />
      <line x1="10.25" y1="6.5" x2="13" y2="6.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="square" />
      <line x1="3" y1="11.5" x2="13" y2="11.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="square" />
    </svg>
  );
}

export const IconSell = (props: JSX.SVGAttributes<SVGSVGElement>) => (
  <svg {...base} class="nav-svg" {...props}>
    <rect x="2" y="2" width="5" height="5" rx="1" />
    <rect x="9" y="2" width="5" height="5" rx="1" />
    <rect x="2" y="9" width="5" height="5" rx="1" />
    <rect x="9" y="9" width="5" height="5" rx="1" />
  </svg>
);

export const IconOrders = (props: JSX.SVGAttributes<SVGSVGElement>) => (
  <svg {...base} class="nav-svg" {...props}>
    <path d="M3.5 2h9v12l-1.5-1-1.5 1-1.5-1-1.5 1-1.5-1-1.5 1V2z" />
    <path d="M6 5.5h4M6 8h4M6 10.5h2.5" />
  </svg>
);

export const IconReports = (props: JSX.SVGAttributes<SVGSVGElement>) => (
  <svg {...base} class="nav-svg" {...props}>
    <path d="M2.5 13.5h11" />
    <path d="M4.5 11V8M8 11V4.5M11.5 11V6.5" />
  </svg>
);

export const IconSettings = (props: JSX.SVGAttributes<SVGSVGElement>) => (
  <svg {...base} class="nav-svg" {...props}>
    <path d="M2.5 4.5h3M9 4.5h4.5M2.5 11.5h7M12.5 11.5h1" />
    <circle cx="7.25" cy="4.5" r="1.5" />
    <circle cx="11" cy="11.5" r="1.5" />
  </svg>
);

export const IconSun = () => (
  <svg {...base} width={15} height={15}>
    <circle cx="8" cy="8" r="2.75" />
    <path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M12.4 3.6l-1.05 1.05M4.65 11.35L3.6 12.4" />
  </svg>
);

export const IconMoon = () => (
  <svg {...base} width={15} height={15}>
    <path d="M12.75 9.9A5.25 5.25 0 0 1 6.1 3.25a5.5 5.5 0 1 0 6.65 6.65z" />
  </svg>
);

export const IconUser = () => (
  <svg {...base} width={14} height={14}>
    <circle cx="8" cy="5.5" r="2.5" />
    <path d="M3 13c.6-2.5 2.6-3.75 5-3.75s4.4 1.25 5 3.75" />
  </svg>
);

export const IconBarcode = () => (
  <svg {...base} width={18} height={18}>
    <path d="M2 5V3a1 1 0 0 1 1-1h2M14 5V3a1 1 0 0 0-1-1h-2M2 11v2a1 1 0 0 0 1 1h2M14 11v2a1 1 0 0 1-1 1h-2" />
    <path d="M5 5.5v5M7.5 5.5v5M9.5 5.5v5M11.5 5.5v5" />
  </svg>
);

export const IconTrash = () => (
  <svg {...base} width={16} height={16}>
    <path d="M2.5 4.5h11M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5" />
    <path d="M4.25 4.5l.6 8.5a1 1 0 0 0 1 .9h4.3a1 1 0 0 0 1-.9l.6-8.5" />
  </svg>
);

export const IconClose = () => (
  <svg {...base} width={16} height={16}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </svg>
);

export const IconKeyboard = () => (
  <svg {...base} width={15} height={15}>
    <circle cx="8" cy="8" r="6" />
    <path d="M6.4 6.3a1.7 1.7 0 0 1 3.2.7c0 1.1-1.6 1.3-1.6 2.5" />
    <circle cx="8" cy="11.5" r="0.5" fill="currentColor" stroke="none" />
  </svg>
);
