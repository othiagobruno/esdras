// Gera o build web do app Expo (react-native-web) dentro de desktop/web.
// A URL da API vem de EXPO_PUBLIC_API_URL (padrão: http://localhost:8787 para desenvolvimento).
import { execSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, '../../app');
const outDir = resolve(here, '../web');

rmSync(outDir, { recursive: true, force: true });
const env = { ...process.env, EXPO_PUBLIC_API_URL: process.env.EXPO_PUBLIC_API_URL || 'http://localhost:8787' };
console.log(`> expo export (web) com API ${env.EXPO_PUBLIC_API_URL}`);
execSync(`npx expo export --platform web --output-dir "${outDir}" --clear`, { cwd: appDir, stdio: 'inherit', env });
