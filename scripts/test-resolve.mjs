// Test output lives in the sandbox, outside the repository: resolve npm packages from the repository instead.
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoUrl = pathToFileURL(path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'package.json')).href;
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      const bare = !specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.includes(':');
      if (bare && error?.code === 'ERR_MODULE_NOT_FOUND') return next(specifier, { ...context, parentURL: repoUrl });
      throw error;
    }
  },
});
