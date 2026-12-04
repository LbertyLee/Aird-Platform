export function pearsonCorrelation(
  pairs: ReadonlyArray<{ x: number; y: number }>,
): number | null {
  if (pairs.length < 3) return null;
  const meanX = pairs.reduce((sum, point) => sum + point.x, 0) / pairs.length;
  const meanY = pairs.reduce((sum, point) => sum + point.y, 0) / pairs.length;
  const covariance = pairs.reduce((sum, point) => sum + (point.x - meanX) * (point.y - meanY), 0);
  const varianceX = pairs.reduce((sum, point) => sum + (point.x - meanX) ** 2, 0);
  const varianceY = pairs.reduce((sum, point) => sum + (point.y - meanY) ** 2, 0);
  const divisor = Math.sqrt(varianceX) * Math.sqrt(varianceY);
  const correlation = covariance / divisor;
  return Number.isFinite(correlation) ? Math.max(-1, Math.min(1, correlation)) : null;
}
