import './build-analysis.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
execFileSync(process.execPath, ['--test', 'tests/signal-pipeline.test.mjs'], { cwd: root, stdio: 'inherit', windowsHide: true });
execFileSync(process.execPath, [fileURLToPath(new URL('../examples/signal-pipeline.mjs', import.meta.url))], { cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: 'inherit', windowsHide: true });
