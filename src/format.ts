export function formatTokenCount(count: number): string {
  return Math.max(0, Math.round(count)).toLocaleString("en-US");
}
