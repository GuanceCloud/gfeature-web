type Version = { core: string[]; prerelease: string[] };

export const versionOperators = new Set([
  'semver_equals', 'semver_not_equals', 'semver_less_than', 'semver_less_or_equal',
  'semver_greater_than', 'semver_greater_or_equal',
]);

const versionPattern = /^([0-9]+(?:\.[0-9]+)*)(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?(?![\s\S])/;
const digits = /^[0-9]+$/;

export function parseVersion(value: unknown): Version | undefined {
  if (typeof value !== 'string') return;
  const match = versionPattern.exec(value);
  if (!match) return;
  const core = match[1]!.split('.');
  const prerelease = match[2]?.split('.') ?? [];
  if (core.some(part => part.length > 1 && part[0] === '0') ||
      prerelease.some(part => part.length > 1 && part[0] === '0' && digits.test(part))) return;
  while (core.at(-1) === '0') core.pop();
  return { core, prerelease };
}

function compareIdentifiers(left: string, right: string): number {
  const a = digits.test(left);
  const b = digits.test(right);
  if (a !== b) return a ? -1 : 1;
  if (a && left.length !== right.length) return left.length - right.length;
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareParts(left: string[], right: string[]): number {
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const order = compareIdentifiers(left[i]!, right[i]!);
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

export function matchesVersion(operator: string, actual: unknown, expected: unknown): boolean {
  const left = parseVersion(actual);
  const right = parseVersion(expected);
  if (!left || !right) return false;
  const order = compareParts(left.core, right.core) ||
    (left.prerelease.length && right.prerelease.length
      ? compareParts(left.prerelease, right.prerelease)
      : right.prerelease.length - left.prerelease.length);
  switch (operator) {
    case 'semver_equals': return order === 0;
    case 'semver_not_equals': return order !== 0;
    case 'semver_less_than': return order < 0;
    case 'semver_less_or_equal': return order <= 0;
    case 'semver_greater_than': return order > 0;
    case 'semver_greater_or_equal': return order >= 0;
    default: return false;
  }
}
