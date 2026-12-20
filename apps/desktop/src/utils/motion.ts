/**
 * Reduced-motion gate for JS-driven motion (QA-05). CSS transitions and
 * `scroll-behavior` are collapsed by the `prefers-reduced-motion` block in
 * index.css, but an explicit `behavior: 'smooth'` in scrollIntoView/scrollTo
 * overrides that, so call sites must ask here instead of hard-coding smooth.
 */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** `'smooth'` normally, instant (`'auto'`) under prefers-reduced-motion. */
export function smoothScrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}
