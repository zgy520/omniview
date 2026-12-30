import { useId } from 'react';

interface IconProps {
  size?: number;
  className?: string;
}

export function IconBrand({ size = 16, className = '' }: IconProps) {
  const uid = useId();
  const bgId = `${uid}-bg`;
  const cyanId = `${uid}-cyan`;
  const indigoId = `${uid}-indigo`;
  const eyeId = `${uid}-eye`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 1024 1024"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={bgId} x1="96" y1="64" x2="928" y2="960" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1E293B" />
          <stop offset="55%" stopColor="#0F172A" />
          <stop offset="100%" stopColor="#090E1A" />
        </linearGradient>
        <linearGradient id={cyanId} x1="200" y1="160" x2="640" y2="760" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#0284C7" />
        </linearGradient>
        <linearGradient id={indigoId} x1="400" y1="180" x2="840" y2="780" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#818CF8" />
          <stop offset="100%" stopColor="#4F46E5" />
        </linearGradient>
        <linearGradient id={eyeId} x1="340" y1="460" x2="684" y2="630" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0EA5E9" />
          <stop offset="50%" stopColor="#2563EB" />
          <stop offset="100%" stopColor="#4F46E5" />
        </linearGradient>
      </defs>
      <rect x="48" y="48" width="928" height="928" rx="216" fill={`url(#${bgId})`} />
      <g transform="rotate(-11 512 560)">
        <rect x="248" y="216" width="444" height="580" rx="68" fill={`url(#${cyanId})`} fillOpacity="0.92" />
      </g>
      <g transform="rotate(10 512 560)">
        <rect x="332" y="216" width="444" height="580" rx="68" fill={`url(#${indigoId})`} fillOpacity="0.92" />
      </g>
      <path
        d="M332 192H592L748 348V764C748 803.765 715.765 836 676 836H348C308.235 836 276 803.765 276 764V248C276 217.072 301.072 192 332 192Z"
        fill="#F8FAFC"
      />
      <path d="M592 192V304C592 328.301 611.699 348 636 348H748L592 192Z" fill="#CBD5E1" />
      <path
        d="M352 544C398 462 454 422 512 422C570 422 626 462 672 544C626 626 570 666 512 666C454 666 398 626 352 544Z"
        fill={`url(#${eyeId})`}
      />
      <circle cx="512" cy="544" r="64" fill="#FFFFFF" />
      <circle cx="512" cy="544" r="32" fill="#0F172A" />
      <circle cx="525" cy="530" r="11" fill="#FFFFFF" />
    </svg>
  );
}

export function IconHome({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2 7 8 2l6 5" />
      <path d="M3.5 6.3V13.3a.7.7 0 0 0 .7.7h2.5v-4h2.6v4h2.5a.7.7 0 0 0 .7-.7V6.3" />
    </svg>
  );
}

export function IconPlus({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" className={className} aria-hidden="true">
      <path d="M8 3.2v9.6M3.2 8h9.6" />
    </svg>
  );
}

export function IconUpload({ size = 22, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M8 10.7V2.7M8 2.7 5 5.7M8 2.7l3 3" />
      <path d="M2.7 10.7v2a1.3 1.3 0 0 0 1.3 1.3h8a1.3 1.3 0 0 0 1.3-1.3v-2" />
    </svg>
  );
}

export function IconSearch({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <circle cx="7.2" cy="7.2" r="4.6" />
      <path d="m13.3 13.3-2.6-2.6" />
    </svg>
  );
}

export function IconCommand({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" data-icon="command" className={className} aria-hidden="true">
      <path d="M10.8 4.2a1.8 1.8 0 1 1 1.8 1.8H3.4a1.8 1.8 0 1 1 1.8-1.8v7.6a1.8 1.8 0 1 1-1.8-1.8h9.2a1.8 1.8 0 1 1-1.8 1.8V4.2Z" />
    </svg>
  );
}

export function IconSource({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M5.5 4.2 1.8 8l3.7 3.8M10.5 4.2 14.2 8l-3.7 3.8" />
    </svg>
  );
}

export function IconPreview({ size = 15, className = '' }: IconProps) {
  return <IconEye size={size} className={className} />;
}

export function IconSnapshot({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <circle cx="4" cy="4" r="2" />
      <path d="M5.4 5.4 8 8" />
      <path d="M13.3 2.7 5.4 10.6" />
      <circle cx="4" cy="12" r="2" />
      <path d="M9.9 9.9 13.3 13.3" />
    </svg>
  );
}

export function IconSettings({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <circle cx="8" cy="8" r="2.2" />
      <path d="M13 8c0-.4 0-.8-.1-1.1l1.2-.9-1.1-1.9-1.4.5c-.6-.5-1.2-.9-1.9-1.1L9.4 2H6.6l-.3 1.5c-.7.2-1.3.6-1.9 1.1l-1.4-.5-1.1 1.9 1.2.9C3 7.2 3 7.6 3 8s0 .8.1 1.1l-1.2.9L3 11.9l1.4-.5c.6.5 1.2.9 1.9 1.1l.3 1.5h2.8l.3-1.5c.7-.2 1.3-.6 1.9-1.1l1.4.5 1.1-1.9-1.2-.9c.1-.3.1-.7.1-1.1Z" />
    </svg>
  );
}

export function IconSun({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" className={className} aria-hidden="true">
      <circle cx="8" cy="8" r="2.8" />
      <path d="M8 1.5v1.4M8 13.1v1.4M3.4 3.4l1 1M11.6 11.6l1 1M1.5 8h1.4M13.1 8h1.4M3.4 12.6l1-1M11.6 4.4l1-1" />
    </svg>
  );
}

export function IconMoon({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M13.8 8.6A5.8 5.8 0 1 1 7.4 2.2a4.5 4.5 0 0 0 6.4 6.4Z" />
    </svg>
  );
}

export function IconClose({ size = 12, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" data-icon="close" className={className} aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

export function IconMore({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" className={className} aria-hidden="true">
      <circle cx="3.5" cy="8" r="1.2" />
      <circle cx="8" cy="8" r="1.2" />
      <circle cx="12.5" cy="8" r="1.2" />
    </svg>
  );
}

export function IconFileOpen({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M4.2 6V2.8A1.2 1.2 0 0 1 5.4 1.6h4l3.8 3.8v7.8a1.2 1.2 0 0 1-1.2 1.2H5.4a1.2 1.2 0 0 1-1.2-1.2V12.5M9.2 1.7v3.9h3.9" />
      <path d="M1.5 9.3h7m-2.5-2.5 2.5 2.5-2.5 2.5" />
    </svg>
  );
}

export function IconFolderOpen({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h2.6l1.3 1.4h5.7A1.2 1.2 0 0 1 14 5.6v1.2" />
      <path d="M2 6.8h12l-1.2 5.4a1.2 1.2 0 0 1-1.2 1H4.4a1.2 1.2 0 0 1-1.2-1L2 6.8Z" />
    </svg>
  );
}

export function IconExternalLink({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M9.5 2.5h4v4M6.8 9.2l6.7-6.7" />
      <path d="M12 8.8v3.4a1.3 1.3 0 0 1-1.3 1.3H3.8a1.3 1.3 0 0 1-1.3-1.3V5.3A1.3 1.3 0 0 1 3.8 4h3.4" />
    </svg>
  );
}

export function IconSidebar({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2" y="2.8" width="12" height="10.4" rx="1.4" />
      <path d="M6 2.8v10.4" />
    </svg>
  );
}

export function IconChevronLeft({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={`ov-dir-glyph ${className}`} aria-hidden="true">
      <path d="M10 12 6 8l4-4" />
    </svg>
  );
}

export function IconChevronRight({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={`ov-dir-glyph ${className}`} aria-hidden="true">
      <path d="m6 12 4-4-4-4" />
    </svg>
  );
}

export function IconChevronsLeft({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={`ov-dir-glyph ${className}`} aria-hidden="true">
      <path d="M12 11.8 8.2 8 12 4.2M7.5 11.8 3.7 8l3.8-3.8" />
    </svg>
  );
}

export function IconChevronsRight({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={`ov-dir-glyph ${className}`} aria-hidden="true">
      <path d="M4 11.8 7.8 8 4 4.2M8.5 11.8 12.3 8 8.5 4.2" />
    </svg>
  );
}

export function IconTypography({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2.5 12 6.2 3.4 9.9 12M4 9h4.4" />
      <path d="M11.6 12V8.2a1.4 1.4 0 0 1 1.4-1.4h.4" />
    </svg>
  );
}

export function IconWrap({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2 4h12M2 8h10a2 2 0 0 1 0 4H9.4M11.1 10.2 9.3 12l1.8 1.8M2 12h4.2" />
    </svg>
  );
}

export function IconReset({ size = 12, className = '' }: IconProps) {
  return <IconRotateCcw size={size} className={className} />;
}

export function IconRotateCcw({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2.4 8a5.6 5.6 0 1 0 1.7-4L2.4 5.6" />
      <path d="M2.4 2.3v3.3h3.3" />
    </svg>
  );
}

export function IconRotateCw({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M13.6 8a5.6 5.6 0 1 1-1.7-4l1.7 1.6" />
      <path d="M13.6 2.3v3.3h-3.3" />
    </svg>
  );
}

export function IconAlwaysOnTop({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2.5 2.5h11" />
      <rect x="2.5" y="5.5" width="11" height="8" rx="1.4" />
      <path d="M8 11.2V7.8m-1.8 1.7L8 7.7l1.8 1.8" />
    </svg>
  );
}

export function IconHand({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M12 7.3V4a1.3 1.3 0 0 0-2.6 0v2.7M9.4 6.7V2.7a1.3 1.3 0 0 0-2.6 0v4M6.8 7V4a1.3 1.3 0 0 0-2.6 0v5.3" />
      <path d="M12 5.4a1.3 1.3 0 0 1 2.6 0v4a5 5 0 0 1-5 5H8a4.7 4.7 0 0 1-3.8-1.9L2.4 9.9a1.3 1.3 0 0 1 1.9-1.8l1.2 1.2" />
    </svg>
  );
}

export function IconCursorText({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M6 2.8h4M6 13.2h4M8 2.8v10.4" />
    </svg>
  );
}

export function IconLock({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="3" y="7.2" width="10" height="6.6" rx="1.4" />
      <path d="M5.4 7.2V5a2.6 2.6 0 0 1 5.2 0v2.2" />
    </svg>
  );
}

export function IconInfo({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <circle cx="8" cy="8" r="5.8" />
      <path d="M8 10.7V8M8 5.4h.01" />
    </svg>
  );
}

export function IconSplitPane({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2" y="2.8" width="12" height="10.4" rx="1.4" />
      <path d="M8 2.8v10.4" />
    </svg>
  );
}

export function IconPresentation({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="1.8" y="2.6" width="12.4" height="8.6" rx="1.4" />
      <path d="M8 11.2v2.6M5.4 13.8h5.2M6.8 5.4l2.8 1.5-2.8 1.5Z" />
    </svg>
  );
}

export function IconReadingGuide({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2 4h12M2 12h12" opacity="0.45" />
      <rect x="2" y="6.2" width="12" height="3.6" rx="0.8" />
    </svg>
  );
}

export function IconFitWidth({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2 3v10M14 3v10" />
      <path d="M5 8h6" />
      <path d="M6.8 6.2 5 8l1.8 1.8M9.2 6.2 11 8l-1.8 1.8" />
    </svg>
  );
}

export function IconWidthCentered({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2 3v10M14 3v10" opacity="0.45" />
      <rect x="4.75" y="3.75" width="6.5" height="8.5" rx="1" />
      <path d="M6.5 6.5h3M6.5 9.5h3" />
    </svg>
  );
}

export function IconFitPage({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2.5 5.5V2.5h3M13.5 5.5V2.5h-3M2.5 10.5v3h3M13.5 10.5v3h-3" />
      <rect x="5.5" y="5.5" width="5" height="5" rx="0.6" />
    </svg>
  );
}

export function IconFilmstrip({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="8" rx="1.2" />
      <rect x="2.2" y="12.2" width="3" height="2" rx="0.4" />
      <rect x="6.5" y="12.2" width="3" height="2" rx="0.4" />
      <rect x="10.8" y="12.2" width="3" height="2" rx="0.4" />
    </svg>
  );
}

export function IconFlipH({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M8 2.5v11" strokeDasharray="1.5 1.5" />
      <path d="M2.5 12 6 4v8H2.5z" />
      <path d="M13.5 12 10 4v8h3.5z" fill="currentColor" fillOpacity="0.2" />
    </svg>
  );
}

export function IconFlipV({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2.5 8h11" strokeDasharray="1.5 1.5" />
      <path d="M4 2.5 12 6H4V2.5z" />
      <path d="M4 13.5 12 10H4v3.5z" fill="currentColor" fillOpacity="0.2" />
    </svg>
  );
}

export function IconPixelGrid({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.2" />
      <path d="M6.2 2.5v11M9.8 2.5v11M2.5 6.2h11M2.5 9.8h11" />
    </svg>
  );
}

export function IconCopy({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="5.2" y="5.2" width="8.3" height="8.3" rx="1.3" />
      <path d="M3.3 10.8H3a1.2 1.2 0 0 1-1.2-1.2V3A1.2 1.2 0 0 1 3 1.8h6.6A1.2 1.2 0 0 1 10.8 3v.3" />
    </svg>
  );
}

export function IconImageTune({ size = 14, className = '' }: IconProps) {
  return <IconSliders size={size} className={className} />;
}

export function IconEyedropper({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="m10.8 2.4 2.8 2.8-1.5 1.5-2.8-2.8 1.5-1.5z" />
      <path d="m9.3 3.9 2.8 2.8-6.3 6.3-2.9.6.6-2.9 5.8-6.8z" />
    </svg>
  );
}

export function IconPlay({ size = 12, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" className={className} aria-hidden="true">
      <path d="M4.2 2.8a.6.6 0 0 1 .9-.5l8 5.2a.6.6 0 0 1 0 1l-8 5.2a.6.6 0 0 1-.9-.5V2.8z" />
    </svg>
  );
}

export function IconPause({ size = 12, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" className={className} aria-hidden="true">
      <rect x="3.5" y="2.8" width="3" height="10.4" rx="0.8" />
      <rect x="9.5" y="2.8" width="3" height="10.4" rx="0.8" />
    </svg>
  );
}

export function IconSort({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" className={className} aria-hidden="true">
      <path d="M2.5 4.2h11M4.5 8h7M6.5 11.8h3" />
    </svg>
  );
}

export function IconPrint({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M4.5 5.5V2.5h7v3M4.5 11.5H3a1.2 1.2 0 0 1-1.2-1.2V7A1.2 1.2 0 0 1 3 5.8h10A1.2 1.2 0 0 1 14.2 7v3.3a1.2 1.2 0 0 1-1.2 1.2h-1.5" />
      <rect x="4.5" y="9.5" width="7" height="4" rx="0.6" />
    </svg>
  );
}

export function IconLayout({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2.2" y="2.2" width="11.6" height="11.6" rx="1.6" />
      <path d="M8 2.2v11.6M2.2 8h5.8" />
    </svg>
  );
}

export function IconNotes({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2.5" y="2.2" width="11" height="11.6" rx="1.4" />
      <path d="M5 5.5h6M5 8.2h6M5 10.9h3.8" />
    </svg>
  );
}

export function IconMinus({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" className={className} aria-hidden="true">
      <path d="M3.5 8h9" />
    </svg>
  );
}

export function IconBookmark({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M4 2.5h8a1 1 0 0 1 1 1v10.2l-5-3.1-5 3.1V3.5a1 1 0 0 1 1-1Z" />
    </svg>
  );
}

export function IconWinMin({ size = 11, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" className={className} aria-hidden="true">
      <path d="M2 6h8" />
    </svg>
  );
}

export function IconWinMax({ size = 11, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" className={className} aria-hidden="true">
      <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" />
    </svg>
  );
}

export function IconWinClose({ size = 11, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" className={className} aria-hidden="true">
      <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
    </svg>
  );
}

export function IconPin({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M9.8 2.2l4 4-1.8 1.2-1.8 1.8.4 2.4-1.2 1.2-3.2-3.2L3 12.8l-.8-.8 3.2-3.2-3.2-3.2 1.2-1.2 2.4.4 1.8-1.8 1.2-1.8Z" />
    </svg>
  );
}

export function IconStar({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M8 1.9l1.85 3.75 4.15.6-3 2.93.71 4.12L8 11.35 4.29 13.3 5 9.18l-3-2.93 4.15-.6L8 1.9Z" />
    </svg>
  );
}

export function IconKeyboard({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="1.5" y="3.5" width="13" height="9" rx="1.6" />
      <path d="M4 6.5h1M7 6.5h1M10 6.5h2M4 9.5h8" />
    </svg>
  );
}

export function IconArrowLeft({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={`ov-dir-glyph ${className}`} aria-hidden="true">
      <path d="M13 8H3.5M7.5 4L3.2 8l4.3 4" />
    </svg>
  );
}

export function IconArrowRight({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={`ov-dir-glyph ${className}`} aria-hidden="true">
      <path d="M3 8h9.5M8.5 4l4.3 4-4.3 4" />
    </svg>
  );
}

export function IconArrowUp({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M8 13V3.5M4 7.5L8 3.2l4 4.3" />
    </svg>
  );
}

export function IconRefresh({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M13 8a5 5 0 1 1-1.5-3.57L13 6" />
      <path d="M13 2.5V6h-3.5" />
    </svg>
  );
}

export function IconChevronDown({ size = 12, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}

export function IconFilter({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2.2 3.2h11.6l-4.4 5.2v4.1l-2.8-1.4V8.4L2.2 3.2Z" />
    </svg>
  );
}

export function IconSliders({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2.5 4h7M12.5 4h1M2.5 8h2M7.5 8h6M2.5 12h6M11.5 12h2" />
      <circle cx="11" cy="4" r="1.4" />
      <circle cx="6" cy="8" r="1.4" />
      <circle cx="10" cy="12" r="1.4" />
    </svg>
  );
}

export function IconViewList({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M5.5 4h8M5.5 8h8M5.5 12h8" />
      <circle cx="2.7" cy="4" r="0.8" fill="currentColor" stroke="none" />
      <circle cx="2.7" cy="8" r="0.8" fill="currentColor" stroke="none" />
      <circle cx="2.7" cy="12" r="0.8" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconViewGrid({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2.2" y="2.2" width="4.8" height="4.8" rx="1" />
      <rect x="9" y="2.2" width="4.8" height="4.8" rx="1" />
      <rect x="2.2" y="9" width="4.8" height="4.8" rx="1" />
      <rect x="9" y="9" width="4.8" height="4.8" rx="1" />
    </svg>
  );
}

export function IconViewColumns({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="1.8" y="2.5" width="12.4" height="11" rx="1.4" />
      <path d="M6 2.5v11M10 2.5v11" />
    </svg>
  );
}

export function IconHardDrive({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2.5 8.5l1.6-4.7A1.2 1.2 0 0 1 5.2 3h5.6a1.2 1.2 0 0 1 1.1.8l1.6 4.7" />
      <rect x="2" y="8.5" width="12" height="4.5" rx="1.2" />
      <circle cx="11.2" cy="10.75" r="0.65" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconDesktop({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2" y="2.8" width="12" height="8.2" rx="1.3" />
      <path d="M5.5 13.5h5M8 11v2.5" />
    </svg>
  );
}

export function IconDownload({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M8 2.5v7.5M5 7.2l3 3 3-3M2.8 12.8h10.4" />
    </svg>
  );
}

export function IconFileText({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M4.2 2h4.9L12.5 5.4v8.1a1 1 0 0 1-1 1H4.2a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z" />
      <path d="M9 2v3.5h3.5M5.5 8.5h5M5.5 11h3.5" />
    </svg>
  );
}

export function IconImage({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2" y="2.8" width="12" height="10.4" rx="1.4" />
      <circle cx="5.5" cy="6.2" r="1.1" />
      <path d="M2.5 11.4l3.3-3.1 2.5 2.3 2.2-2.1 3 2.9" />
    </svg>
  );
}

export function IconMusic({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M6.2 11.8V4l6.5-1.5v7.8" />
      <circle cx="4.5" cy="11.8" r="1.7" />
      <circle cx="11" cy="10.3" r="1.7" />
    </svg>
  );
}

export function IconVideo({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="1.8" y="3.5" width="8.8" height="9" rx="1.4" />
      <path d="M10.6 6.4l3.6-2v7.2l-3.6-2V6.4Z" />
    </svg>
  );
}

export function IconMonitor({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="8.5" rx="1.2" />
      <path d="M5 13.5h6M8 11v2.5M4.5 5.2h2M4.5 7.4h4" />
    </svg>
  );
}

export function IconMaximize({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5L9.2 6.8M2.5 13.5l4.3-4.3" />
    </svg>
  );
}

export function IconMinimize({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M13.5 6.5h-4v-4M2.5 9.5h4v4M9.5 6.5l4-4M6.5 9.5l-4 4" />
    </svg>
  );
}

export function IconCollection({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2.2 6L8 2.8 13.8 6 8 9.2 2.2 6Z" />
      <path d="M2.2 9.2L8 12.4l5.8-3.2" />
    </svg>
  );
}

export function IconFolderFilled({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={`shrink-0 ${className}`} aria-hidden="true">
      <path
        d="M2 4.1A1.1 1.1 0 0 1 3.1 3h2.8l1.25 1.45h5.75A1.1 1.1 0 0 1 14 5.55v6.35A1.1 1.1 0 0 1 12.9 13H3.1A1.1 1.1 0 0 1 2 11.9V4.1Z"
        fill="currentColor"
        fillOpacity="0.22"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function IconFolderPlus({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2 4.1A1.1 1.1 0 0 1 3.1 3h2.8l1.25 1.45h5.75A1.1 1.1 0 0 1 14 5.55v6.35A1.1 1.1 0 0 1 12.9 13H3.1A1.1 1.1 0 0 1 2 11.9V4.1Z" />
      <path d="M8 6.8v4M6 8.8h4" />
    </svg>
  );
}

export function IconFilePlus({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M9.5 2H4.2A1.2 1.2 0 0 0 3 3.2v9.6A1.2 1.2 0 0 0 4.2 14h7.6a1.2 1.2 0 0 0 1.2-1.2V5.5L9.5 2Z" />
      <path d="M9.5 2v3.5H13M8 7.5v4M6 9.5h4" />
    </svg>
  );
}

export function IconPencil({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M11.3 2.7a1.4 1.4 0 0 1 2 2L5.5 12.5 2.5 13.5l1-3 7.8-7.8Z" />
    </svg>
  );
}

export function IconTrash({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2.5 4h11M6 4V2.5h4V4M4.5 4l.7 9a1 1 0 0 0 1 .9h3.6a1 1 0 0 0 1-.9l.7-9" />
    </svg>
  );
}

export function IconScissors({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <circle cx="4" cy="4.2" r="1.8" />
      <circle cx="4" cy="11.8" r="1.8" />
      <path d="M5.4 5.4 13 12.2M5.4 10.6 13 3.8" />
    </svg>
  );
}

export function IconClipboardPaste({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M5.8 2.5h4.4a.8.8 0 0 1 .8.8v1H5v-1a.8.8 0 0 1 .8-.8Z" />
      <path d="M5 3.5H3.8A1.2 1.2 0 0 0 2.6 4.7v8.1A1.2 1.2 0 0 0 3.8 14h8.4a1.2 1.2 0 0 0 1.2-1.2V4.7a1.2 1.2 0 0 0-1.2-1.2H11" />
    </svg>
  );
}

export function IconEye({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M1.8 8s2.4-4.2 6.2-4.2S14.2 8 14.2 8s-2.4 4.2-6.2 4.2S1.8 8 1.8 8Z" />
      <circle cx="8" cy="8" r="1.8" />
    </svg>
  );
}

export function IconEyeOff({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2.2 2.2l11.6 11.6" />
      <path d="M6.4 4.1A6 6 0 0 1 8 3.8c3.8 0 6.2 4.2 6.2 4.2a11.3 11.3 0 0 1-2.2 2.7M9.6 11.9A6 6 0 0 1 8 12.2C4.2 12.2 1.8 8 1.8 8a11.3 11.3 0 0 1 2.3-2.8" />
    </svg>
  );
}

function resolveFileBadgeColor(ext?: string, viewerKind?: string): string {
  const normalizedExt = (ext ?? '').trim().toLowerCase().replace(/^\./, '');
  const normalizedKind = (viewerKind ?? '').trim().toLowerCase();

  if (normalizedKind === 'pdf' || normalizedExt === 'pdf') {
    return 'var(--ov-log-error)';
  }
  if (normalizedKind === 'epub' || normalizedExt === 'epub') {
    return 'var(--ov-syn-keyword)';
  }
  if (
    normalizedKind === 'image' ||
    ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'bmp', 'ico', 'avif', 'tif', 'tiff', 'cr2', 'cr3', 'nef', 'nrw', 'arw', 'srf', 'sr2', 'dng', 'orf', 'rw2', 'pef', 'srw', 'raf', 'erf', 'kdc', 'dcs', 'iiq', '3fr', 'fff', 'mos', 'x3f', 'mrw'].includes(
      normalizedExt,
    )
  ) {
    return 'var(--ov-syn-string)';
  }
  if (['xlsx', 'xls', 'ods', 'csv', 'tsv'].includes(normalizedExt)) {
    return 'var(--ov-syn-string)';
  }
  if (['pptx', 'ppt', 'odp'].includes(normalizedExt)) {
    return 'var(--ov-syn-number)';
  }
  if (normalizedKind === 'office' || ['docx', 'doc', 'odt', 'rtf'].includes(normalizedExt)) {
    return 'var(--ov-log-info)';
  }
  if (['md', 'markdown', 'mdx'].includes(normalizedExt)) {
    return 'var(--ov-log-info)';
  }
  if (['json', 'jsonc', 'yaml', 'yml', 'toml', 'xml', 'ini', 'conf', 'cfg'].includes(normalizedExt)) {
    return 'var(--ov-syn-number)';
  }
  if (
    [
      'rs',
      'ts',
      'tsx',
      'js',
      'jsx',
      'py',
      'go',
      'java',
      'kt',
      'c',
      'cpp',
      'cc',
      'h',
      'hpp',
      'cs',
      'css',
      'scss',
      'html',
      'sql',
      'sh',
      'ps1',
    ].includes(normalizedExt)
  ) {
    return 'var(--ov-syn-type)';
  }
  return 'var(--ov-muted)';
}

function resolveFileBadgeFamily(ext?: string, viewerKind?: string):
  'pdf' | 'epub' | 'image' | 'spreadsheet' | 'slides' | 'markdown' | 'config' | 'code' | 'office' | 'canvas' | 'text' {
  const e = (ext ?? '').trim().toLowerCase().replace(/^\./, '');
  const k = (viewerKind ?? '').trim().toLowerCase();
  if (k === 'canvas_page' || e === 'ovnote') return 'canvas';
  if (k === 'pdf' || e === 'pdf') return 'pdf';
  if (k === 'epub' || e === 'epub') return 'epub';
  if (
    k === 'image' ||
    ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'bmp', 'ico', 'avif', 'tif', 'tiff', 'cr2', 'cr3', 'nef', 'nrw', 'arw', 'srf', 'sr2', 'dng', 'orf', 'rw2', 'pef', 'srw', 'raf', 'erf', 'kdc', 'dcs', 'iiq', '3fr', 'fff', 'mos', 'x3f', 'mrw'].includes(e)
  ) return 'image';
  if (['xlsx', 'xls', 'ods', 'csv', 'tsv'].includes(e)) return 'spreadsheet';
  if (['pptx', 'ppt', 'odp'].includes(e)) return 'slides';
  if (['md', 'markdown', 'mdx'].includes(e)) return 'markdown';
  if (['json', 'jsonc', 'yaml', 'yml', 'toml', 'xml', 'ini', 'conf', 'cfg'].includes(e)) return 'config';
  if (
    ['rs', 'ts', 'tsx', 'js', 'jsx', 'py', 'go', 'java', 'kt', 'c', 'cpp', 'cc', 'h', 'hpp', 'cs', 'css', 'scss', 'html', 'sql', 'sh', 'ps1'].includes(e)
  ) return 'code';
  if (k === 'office' || ['docx', 'doc', 'odt', 'rtf'].includes(e)) return 'office';
  return 'text';
}

export function FileTypeBadgeIcon({
  ext,
  viewerKind,
  size = 15,
}: {
  ext?: string;
  viewerKind?: string;
  size?: number;
}) {
  const color = resolveFileBadgeColor(ext, viewerKind);
  const family = resolveFileBadgeFamily(ext, viewerKind);
  return (
    <span
      style={{ width: `${size}px`, height: `${size}px`, color }}
      className="inline-flex shrink-0 items-center justify-center select-none"
      aria-hidden="true"
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {family === 'image' ? (
          <>
            <rect x="2" y="2.6" width="12" height="10.8" rx="1.4" />
            <circle cx="5.4" cy="6" r="1" />
            <path d="M2.5 11.4 5.8 8.3l2.4 2.2 2-1.8 3.3 2.9" />
          </>
        ) : family === 'epub' ? (
          <>
            <path d="M3.2 2.4h8.6a1.2 1.2 0 0 1 1.2 1.2v8.8a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 12.4V3.6a1.2 1.2 0 0 1 1.2-1.2Z" />
            <path d="M5 2.4v11.2M7.2 6h3.6M7.2 8.5h2.6" />
          </>
        ) : family === 'spreadsheet' ? (
          <>
            <rect x="2" y="2.4" width="12" height="11.2" rx="1.2" />
            <path d="M2 6.2h12M2 9.9h12M6.4 6.2v7.4" />
          </>
        ) : family === 'canvas' ? (
          <>
            <rect x="2.6" y="2.2" width="10.8" height="11.6" rx="1.4" />
            <path d="M5.4 2.2v11.6M7.6 6h3.6M7.6 8.8h2.6" />
          </>
        ) : family === 'slides' ? (
          <>
            <rect x="1.8" y="2.6" width="12.4" height="8.8" rx="1.2" />
            <path d="M8 11.4v2.2M5.5 13.6h5M6.8 5.2 9.8 7 6.8 8.8Z" />
          </>
        ) : (
          <>
            <path d="M4.2 1.8h5l3.6 3.6v8a.8.8 0 0 1-.8.8H4.2a.8.8 0 0 1-.8-.8V2.6a.8.8 0 0 1 .8-.8Z" />
            <path d="M9.1 1.9v3.6h3.6" />
            {family === 'pdf' && <path d="M5.4 9h5.2M5.4 11.4h3.2" strokeWidth="1.5" />}
            {family === 'markdown' && <path d="M5.3 11.6V8.2l1.6 1.8 1.6-1.8v3.4M10.4 8.2v3.2" strokeWidth="1.2" />}
            {family === 'code' && <path d="M6.8 8.2 5.2 9.9l1.6 1.7M9.2 8.2l1.6 1.7-1.6 1.7" strokeWidth="1.2" />}
            {family === 'config' && <path d="M6.8 7.8c-.9 0-.9.8-.9 1.6s-.4.6-.4.6.4 0 .4.6 0 1.6.9 1.6M9.2 7.8c.9 0 .9.8.9 1.6s.4.6.4.6-.4 0-.4.6 0 1.6-.9 1.6" strokeWidth="1.15" />}
            {(family === 'office' || family === 'text') && <path d="M5.5 8.5h5M5.5 11.1h3.5" />}
          </>
        )}
      </svg>
    </span>
  );
}

export function IconCheck({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" data-icon="check" className={className} aria-hidden="true">
      <path d="m3.2 8.4 3.1 3.1 6.5-6.8" />
    </svg>
  );
}

export function IconCheckSquare({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2.2" y="2.2" width="11.6" height="11.6" rx="2" />
      <path d="m5.2 8.2 1.9 1.9 3.7-4" />
    </svg>
  );
}

export function IconSave({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M3 2.5h8.2L13.5 4.8V13a.8.8 0 0 1-.8.8H3.3a.8.8 0 0 1-.8-.8V3.3a.8.8 0 0 1 .5-.8Z" />
      <path d="M5.2 2.5v3.4h4.8V2.5M4.8 13.8V9.4h6.4v4.4" />
    </svg>
  );
}

export function IconUndo({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M5.6 3.2 2.2 6.6l3.4 3.4" />
      <path d="M2.4 6.6h6.8a4 4 0 0 1 0 8H7.2" />
    </svg>
  );
}

export function IconRedo({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="m10.4 3.2 3.4 3.4-3.4 3.4" />
      <path d="M13.6 6.6H6.8a4 4 0 0 0 0 8h2" />
    </svg>
  );
}

export function IconLink({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M6.8 9.2a2.8 2.8 0 0 0 4 0l2-2a2.8 2.8 0 0 0-4-4L7.7 4.3" />
      <path d="M9.2 6.8a2.8 2.8 0 0 0-4 0l-2 2a2.8 2.8 0 0 0 4 4l1.1-1.1" />
    </svg>
  );
}

export function IconMic({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="5.6" y="1.8" width="4.8" height="7.4" rx="2.4" />
      <path d="M3.4 7.6a4.6 4.6 0 0 0 9.2 0M8 12.2v2.2M5.6 14.4h4.8" />
    </svg>
  );
}

export function IconConnect({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <circle cx="3.2" cy="12.2" r="1.8" />
      <circle cx="12.8" cy="3.8" r="1.8" />
      <path d="M5 12.2c3.2 0 2.8-8.4 6-8.4" />
    </svg>
  );
}

export function IconGrid({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2" y="2" width="12" height="12" rx="1.6" />
      <path d="M6 2v12M10 2v12M2 6h12M2 10h12" />
    </svg>
  );
}

export function IconQuote({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M6.6 5.2H4a1.6 1.6 0 0 0-1.6 1.6v1.6A1.6 1.6 0 0 0 4 10h1.2v1.2A1.6 1.6 0 0 1 3.6 12.8" />
      <path d="M13.2 5.2h-2.6A1.6 1.6 0 0 0 9 6.8v1.6a1.6 1.6 0 0 0 1.6 1.6h1.2v1.2a1.6 1.6 0 0 1-1.6 1.6" />
    </svg>
  );
}

export function IconNotebook({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="3" y="2" width="10.5" height="12" rx="1.6" />
      <path d="M6 2v12M1.8 5.2h2M1.8 8h2M1.8 10.8h2" />
    </svg>
  );
}

export function IconExport({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M8 10.2V2.4M8 2.4 5.2 5.2M8 2.4l2.8 2.8" />
      <path d="M2.6 9.8v2.6a1.4 1.4 0 0 0 1.4 1.4h8a1.4 1.4 0 0 0 1.4-1.4V9.8" />
    </svg>
  );
}

export function IconSplitPreview({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2" y="2.8" width="12" height="10.4" rx="1.4" />
      <path d="M8 2.8v10.4M4 6h2.2M4 8.4h2.2M9.8 6h2.4M9.8 8.4h2M9.8 10.6h2.2" />
    </svg>
  );
}

export function IconBraces({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M5.6 2.8c-1.2 0-1.6.7-1.6 1.8v1.8c0 .8-.5 1.6-1.4 1.6.9 0 1.4.8 1.4 1.6v1.8c0 1.1.4 1.8 1.6 1.8" />
      <path d="M10.4 2.8c1.2 0 1.6.7 1.6 1.8v1.8c0 .8.5 1.6 1.4 1.6-.9 0-1.4.8-1.4 1.6v1.8c0 1.1-.4 1.8-1.6 1.8" />
    </svg>
  );
}

export function IconSaveAs({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M3 2.5h7.6L13 4.9V8.5M3 13.5h5.2M3 2.5a.8.8 0 0 0-.5.8v9.4c0 .4.3.8.5.8" />
      <path d="M5.2 2.5v3h4.5v-3M10.2 11.4l2.4-2.4 1.4 1.4-2.4 2.4-1.8.4.4-1.8Z" />
    </svg>
  );
}

export function IconAlignLeft({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2.5 3.5h11M2.5 7.5h7M2.5 11.5h9" />
    </svg>
  );
}
