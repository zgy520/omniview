/** Presentation-only log count formatting. All calculations, coordinates and
 * evidence keep the original numbers. Keep small counts explicit: compact
 * notation is reserved for quantities that otherwise become long columns. */
export function createLogNumberFormat(locale: string) {
  const exact = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  const compact = new Intl.NumberFormat(locale, {
    notation: 'compact', maximumFractionDigits: 2,
  });
  const percent = new Intl.NumberFormat(locale, {
    style: 'percent', maximumFractionDigits: 2,
  });
  const minimumRatio = 0.0001; // 0.01% at two fractional digits
  return {
    exact: (value: number) => exact.format(value),
    count: (value: number) => (Math.abs(value) >= 10_000 ? compact : exact).format(value),
    ratio: (matched: number, total: number, below: (threshold: string) => string) => {
      if (!(total > 0 && matched >= 0 && matched <= total)) return null;
      const value = matched / total;
      return value > 0 && value < minimumRatio
        ? below(percent.format(minimumRatio))
        : percent.format(value);
    },
  };
}
