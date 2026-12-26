// Where an installed dependency's executable is, wherever npm put it.
import { readFileSync } from 'node:fs';

export function binUrl(name) {
  const manifest = import.meta.resolve(`${name}/package.json`);
  const { bin } = JSON.parse(readFileSync(new URL(manifest), 'utf8'));
  return new URL(typeof bin === 'string' ? bin : bin[name], manifest);
}
