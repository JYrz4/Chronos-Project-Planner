import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const files = new Set(execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
  .split('\0').filter(Boolean));
const patterns = {
  privateKey: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/,
  github: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/,
  aws: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  google: /\bAIza[A-Za-z0-9_-]{35}\b/,
  npm: /\bnpm_[A-Za-z0-9]{36}\b/,
  embeddedCredentials: /https?:\/\/[^\s'":/]+:[^\s'"@/]{10,}@[^\s'"/]+/i,
  secretAssignment: /(?:^|\n)\s*(?:export\s+)?(?:AWS_SECRET_ACCESS_KEY|OPENAI_API_KEY|GITHUB_TOKEN|NPM_TOKEN)\s*[:=]\s*['"]?[A-Za-z0-9_/-]{20,}/,
};
let scanned = 0;
const matches = [];
for (const name of files) {
  const file = path.resolve(root, name);
  const relative = path.relative(root, file);
  if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || !fs.existsSync(file)) continue;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 5 * 1024 * 1024 || /\.(?:png|jpg|webp|woff2?)$/i.test(file)) continue;
  const data = fs.readFileSync(file);
  if (data.includes(0)) continue;
  scanned++;
  data.toString('utf8').split(/\r?\n/).forEach((line, index) => {
    for (const [kind, pattern] of Object.entries(patterns)) {
      if (pattern.test(line)) matches.push({ file: name, line: index + 1, kind });
    }
  });
}
console.log(JSON.stringify({ scanned, candidates: files.size, matches }, null, 2));
if (matches.length) process.exitCode = 1;
