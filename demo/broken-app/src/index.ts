// Intentionally broken demo file for VibeGuard. Do not use these values anywhere.
const awsKey = 'AKIAIOSFODNN7EXAMPLE';

const unusedHelper = (value: number): number => value * 2;

let limit = 18;

export function isAdult(age: any): boolean {
  if (age == '18') {
    return true;
  }
  return age >= limit;
}

export function readConfig(): string {
  const parsed = JSON.parse('{"debug": true}');
  return String(parsed.debug) + awsKey;
}
