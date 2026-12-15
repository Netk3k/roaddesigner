import type { SVGProps } from 'react';

const base = (props: SVGProps<SVGSVGElement>) => ({
  width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, ...props,
});

export const IconSelect = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M5 3l13 8-6 1.5L9 19z" /></svg>
);
export const IconDraw = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M3 20c4-1 5-6 9-8s6-5 9-8" /><circle cx="3" cy="20" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="21" cy="4" r="1.6" /></svg>
);
export const IconEdit = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M4 18L10 8l10 6" /><rect x="2.5" y="16.5" width="3" height="3" /><rect x="8.5" y="6.5" width="3" height="3" /><rect x="18.5" y="12.5" width="3" height="3" /></svg>
);
export const IconRemove = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M16 4l5 5-9.5 9.5H6.5L3 15z" /><path d="M10.5 9.5l5 5M8 20h13" /></svg>
);
export const IconBridge = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M2 10h20M2 14h20" /><path d="M5 14v6M19 14v6M5 20c2-4 12-4 14 0" /><path d="M12 3v4M12 17v4" strokeDasharray="1.5 2" /></svg>
);
export const IconDelete = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6" /></svg>
);
export const IconRoundabout = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><circle cx="12" cy="12" r="6.5" /><circle cx="12" cy="12" r="2.5" /><path d="M12 2v3.5M12 18.5V22M2 12h3.5M18.5 12H22" /></svg>
);
export const IconJunction = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M12 2v20M2 12h20" /><circle cx="12" cy="12" r="3.5" /></svg>
);
export const IconUndo = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M9 14L4 9l5-5" /><path d="M4 9h10a6 6 0 010 12h-3" /></svg>
);
export const IconRedo = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M15 14l5-5-5-5" /><path d="M20 9H10a6 6 0 000 12h3" /></svg>
);
export const IconSave = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M5 3h11l3 3v15H5z" /><path d="M8 3v6h8V3M8 21v-7h8v7" /></svg>
);
export const IconOpen = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M3 6h6l2 2h10v11H3z" /></svg>
);
export const IconNew = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M6 3h8l5 5v13H6z" /><path d="M14 3v5h5M12 11v6M9 14h6" /></svg>
);
export const IconDownload = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M12 3v12M7 10l5 5 5-5M4 20h16" /></svg>
);
export const IconLayers = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M12 3l9 5-9 5-9-5z" /><path d="M3 13l9 5 9-5" /></svg>
);
export const IconSearch = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><circle cx="11" cy="11" r="6.5" /><path d="M20 20l-4.2-4.2" /></svg>
);
export const IconCar = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M5 16V11l2-5h10l2 5v5z" /><path d="M5 11h14M7 16v2M17 16v2" /><circle cx="8.5" cy="13.5" r=".6" /><circle cx="15.5" cy="13.5" r=".6" /></svg>
);
export const IconPause = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M9 6v12M15 6v12" /></svg>
);
export const IconPlay = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M8 5l11 7-11 7z" /></svg>
);
export const IconChevron = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M6 9l6 6 6-6" /></svg>
);
