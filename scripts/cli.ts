import { pathToFileURL } from 'node:url';

export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

export const isMainModule = (metaUrl: string) =>
  Boolean(process.argv[1]) && metaUrl === pathToFileURL(process.argv[1]).href;
