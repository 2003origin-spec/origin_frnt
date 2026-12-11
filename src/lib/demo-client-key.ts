/**
 * Rate-limit key for a visitor. IPv6 users usually own a whole /64, so keying on
 * the full address let one visitor rotate addresses for unlimited free answers
 * (review 08/12/2026).
 */
export function demoClientKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  const groups = ip.split('%')[0].split(':');
  if (ip.includes('::')) {
    const [head, tail] = ip.split('%')[0].split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    const fill = Array(Math.max(0, 8 - left.length - right.length)).fill('0');
    return `${[...left, ...fill, ...right].slice(0, 4).join(':')}::/64`;
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}
