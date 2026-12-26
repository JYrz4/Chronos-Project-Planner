import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

function files(directory) {
  return fs.readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name, 'en'))
    .flatMap((entry) => {
      const file = path.join(directory, entry.name);
      return entry.isDirectory() ? files(file) : entry.isFile() ? [file] : [];
    });
}

function fingerprint(root, paths) {
  const hash = createHash('sha256');
  for (const file of paths) {
    hash.update(path.relative(root, file).split(path.sep).join('/')).update('\0');
    const bytes = fs.readFileSync(file);
    hash.update(String(bytes.length)).update('\0').update(bytes);
  }
  return hash.digest('hex');
}

function current(root) {
  const staticInputs = ['angular.json', 'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.app.json', 'tsconfig.server.json'];
  return {
    source: fingerprint(root, [...staticInputs.map((file) => path.join(root, file)),
      ...['engine', 'server', 'src', 'scripts', 'public'].flatMap((dir) => files(path.join(root, dir)))]),
    compiled: fingerprint(root, ['dist-server', 'dist/chronos/browser'].flatMap((dir) => files(path.join(root, dir)))),
  };
}

export function manifestMatches(root) {
  try {
    const stored = JSON.parse(fs.readFileSync(path.join(root, 'dist', 'chronos-build.json'), 'utf8'));
    const actual = current(root);
    return stored.source === actual.source && stored.compiled === actual.compiled
      && fs.existsSync(path.join(root, 'dist-server', 'server', 'index.js'))
      && fs.existsSync(path.join(root, 'dist', 'chronos', 'browser', 'index.html'));
  } catch { return false; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const root = process.cwd();
  const target = path.join(root, 'dist', 'chronos-build.json');
  fs.writeFileSync(`${target}.tmp`, JSON.stringify(current(root)), { flush: true });
  fs.renameSync(`${target}.tmp`, target);
}
