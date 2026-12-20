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
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M3 10.5L12 3l9 7.5" />
      <path d="M5 9.5V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5" />
    </svg>
  );
}

export function IconPlus({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className={className} aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

export function IconUpload({ size = 22, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M12 16V4m0 0l-4.5 4.5M12 4l4.5 4.5" />
      <path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
    </svg>
  );
}

export function IconSearch({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-3.5-3.5" />
    </svg>
  );
}

export function IconCommand({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" data-icon="command" className={className} aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M7.5 9.5l3 2.5-3 2.5" />
      <path d="M12.5 14.5h4" />
    </svg>
  );
}

export function IconSource({ size = 15 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m8 6-6 6 6 6m8-12 6 6-6 6" />
    </svg>
  );
}

export function IconPreview({ size = 15 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" />
    </svg>
  );
}

export function IconSnapshot({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <circle cx="6" cy="6" r="3" />
      <path d="M8.12 8.12 12 12" />
      <path d="M20 4 8.12 15.88" />
      <circle cx="6" cy="18" r="3" />
      <path d="M14.8 14.8 20 20" />
    </svg>
  );
}

export function IconSettings({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.79 1.02 1.51 1H21a2 2 0 1 1 0 4h-.09c-.72 0-1.25.42-1.51 1z" />
    </svg>
  );
}

export function IconSun({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
    </svg>
  );
}

export function IconMoon({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z" />
    </svg>
  );
}

export function IconClose({ size = 12, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className={className} aria-hidden="true">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

export function IconMore({ size = 15, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <circle cx="5" cy="12" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="19" cy="12" r="1.6" />
    </svg>
  );
}

export function IconFolderOpen({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v2" />
      <path d="M3 10h18l-1.8 8.2a2 2 0 0 1-2 1.8H6.8a2 2 0 0 1-2-1.8L3 10z" />
    </svg>
  );
}

export function IconExternalLink({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M14 4h6v6" />
      <path d="M10 14L20 4" />
      <path d="M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" />
    </svg>
  );
}

export function IconSidebar({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
    </svg>
  );
}

export function IconChevronLeft({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M15 18l-6-6 6-6" />
    </svg>
  );
}

export function IconChevronRight({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M9 18l6-6-6-6" />
    </svg>
  );
}

export function IconTypography({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M4 18L9.5 5 15 18" />
      <path d="M6.2 13.5h6.6" />
      <path d="M17.5 18v-5.5a2 2 0 0 1 2-2h.5" />
    </svg>
  );
}

export function IconWrap({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M3 6h18" />
      <path d="M3 12h15a3 3 0 0 1 0 6h-4" />
      <path d="M16 15l-3 3 3 3" />
      <path d="M3 18h6" />
    </svg>
  );
}

export function IconReset({ size = 12, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  );
}

export function IconRotateCcw({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  );
}

export function IconRotateCw({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
      <path d="M21 3v5h-5" />
    </svg>
  );
}

export function IconHand({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M18 11V6a2 2 0 0 0-4 0v4" />
      <path d="M14 10V4a2 2 0 0 0-4 0v6" />
      <path d="M10 10.5V6a2 2 0 0 0-4 0v8" />
      <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
    </svg>
  );
}

export function IconCursorText({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M9 4h6M9 20h6M12 4v16" />
    </svg>
  );
}

export function IconLock({ size = 20, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}

export function IconInfo({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 16v-4M12 8h.01" />
    </svg>
  );
}

export function IconSplitPane({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M12 4v16" />
    </svg>
  );
}

export function IconPresentation({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2.5" y="4" width="19" height="13" rx="2" />
      <path d="M12 17v4M8 21h8M10 8.5l4.5 2.5-4.5 2.5z" />
    </svg>
  );
}

export function IconReadingGuide({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M3 6h18M3 18h18" opacity="0.45" />
      <rect x="3" y="9.5" width="18" height="5" rx="1" />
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
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="8" rx="1.2" />
      <rect x="2.2" y="12.2" width="3" height="2" rx="0.4" />
      <rect x="6.5" y="12.2" width="3" height="2" rx="0.4" />
      <rect x="10.8" y="12.2" width="3" height="2" rx="0.4" />
    </svg>
  );
}

export function IconFlipH({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M8 2.5v11" strokeDasharray="1.5 1.5" />
      <path d="M2.5 12 6 4v8H2.5z" />
      <path d="M13.5 12 10 4v8h3.5z" fill="currentColor" fillOpacity="0.2" />
    </svg>
  );
}

export function IconFlipV({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2.5 8h11" strokeDasharray="1.5 1.5" />
      <path d="M4 2.5 12 6H4V2.5z" />
      <path d="M4 13.5 12 10H4v3.5z" fill="currentColor" fillOpacity="0.2" />
    </svg>
  );
}

export function IconPixelGrid({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.2" />
      <path d="M6.2 2.5v11M9.8 2.5v11M2.5 6.2h11M2.5 9.8h11" />
    </svg>
  );
}

export function IconCopy({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="5.2" y="5.2" width="8.3" height="8.3" rx="1.3" />
      <path d="M3.3 10.8H3a1.2 1.2 0 0 1-1.2-1.2V3A1.2 1.2 0 0 1 3 1.8h6.6A1.2 1.2 0 0 1 10.8 3v.3" />
    </svg>
  );
}

export function IconImageTune({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
      <circle cx="5.5" cy="4.5" r="1.4" fill="var(--ov-chrome)" />
      <circle cx="10.5" cy="8" r="1.4" fill="var(--ov-chrome)" />
      <circle cx="6.5" cy="11.5" r="1.4" fill="var(--ov-chrome)" />
    </svg>
  );
}

export function IconEyedropper({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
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
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" className={className} aria-hidden="true">
      <path d="M2.5 4.2h11M4.5 8h7M6.5 11.8h3" />
    </svg>
  );
}

export function IconPrint({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M4.5 5.5V2.5h7v3M4.5 11.5H3a1.2 1.2 0 0 1-1.2-1.2V7A1.2 1.2 0 0 1 3 5.8h10A1.2 1.2 0 0 1 14.2 7v3.3a1.2 1.2 0 0 1-1.2 1.2h-1.5" />
      <rect x="4.5" y="9.5" width="7" height="4" rx="0.6" />
    </svg>
  );
}

export function IconLayout({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2.2" y="2.2" width="11.6" height="11.6" rx="1.6" />
      <path d="M8 2.2v11.6M2.2 8h5.8" />
    </svg>
  );
}

export function IconNotes({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="2.5" y="2.2" width="11" height="11.6" rx="1.4" />
      <path d="M5 5.5h6M5 8.2h6M5 10.9h3.8" />
    </svg>
  );
}

export function IconMinus({ size = 13, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" className={className} aria-hidden="true">
      <path d="M3.5 8h9" />
    </svg>
  );
}

export function IconBookmark({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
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
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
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
  return (
    <span
      style={{ width: `${size}px`, height: `${size}px`, color }}
      className="inline-flex shrink-0 items-center justify-center select-none"
      aria-hidden="true"
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 20 20"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M5.5 2.5h5.8L15.5 6.7v10.8a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-14a1 1 0 0 1 1-1z" />
        <path d="M11 2.7v4.3h4.3" />
      </svg>
    </span>
  );
}
