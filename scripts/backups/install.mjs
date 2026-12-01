#!/usr/bin/env node
import { trash } from './trash.mjs';
// Run only after human integration. Does not create credentials, keys or backups.
import { execFileSync } from 'node:child_process';
import { cp, mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { command, DEFAULT_HOME, exists, privateDirectory, readJson } from './core.mjs';

export function launchAgent(node, script, config, { health = false } = {}) {
  const escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const home = path.dirname(config);
  const label = health ? 'mx.store-os.backups.health' : 'mx.store-os.backups';
  const log = health ? 'health' : 'agent';
  const calendar = '<key>StartCalendarInterval</key><dict><key>Hour</key><integer>21</integer><key>Minute</key><integer>0</integer></dict>\n';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${[node, script, health ? 'check' : 'run', '--config', config].map(v => `<string>${escape(v)}</string>`).join('')}</array>
<key>RunAtLoad</key><true/>
<key>StartInterval</key><integer>${health ? 300 : 900}</integer>
${health ? '' : calendar}<key>EnvironmentVariables</key><dict><key>TZ</key><string>America/Mexico_City</string><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
<key>StandardOutPath</key><string>${escape(path.join(home, `${log}.out.log`))}</string>
<key>StandardErrorPath</key><string>${escape(path.join(home, `${log}.err.log`))}</string>
<key>ProcessType</key><string>Background</string>
</dict></plist>\n`;
}
async function main() {
  if (process.platform !== 'darwin' || process.argv.slice(2).join(' ') !== '--install-after-merge') throw new Error('Usa macOS y --install-after-merge después del merge humano.');
  process.umask(0o077);
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  if (git(['rev-parse', 'HEAD']) !== git(['rev-parse', 'origin/main']) || git(['status', '--porcelain', '--untracked-files=no'])) throw new Error('Actualiza origin/main y usa el commit integrado sin cambios locales.');
  const configFile = path.join(DEFAULT_HOME, 'config.json'); const config = await readJson(configFile);
  if (config.home !== DEFAULT_HOME) throw new Error('El instalador requiere el directorio local predeterminado.');
  const destination = path.join(DEFAULT_HOME, 'runtime');
  if (await exists(destination)) throw new Error('Ya existe runtime. Desactiva el agente y sigue la guía de actualización.');
  const agents = path.join(homedir(), 'Library/LaunchAgents');
  const plist = path.join(agents, 'mx.store-os.backups.plist');
  const healthPlist = path.join(agents, 'mx.store-os.backups.health.plist');
  if (await exists(plist) || await exists(healthPlist)) throw new Error('Ya existe un agente. Sigue la guía de actualización.');
  const stage = path.join(DEFAULT_HOME, 'runtime-install'); await privateDirectory(stage);
  try {
    await mkdir(path.join(stage, 'scripts'), { mode: 0o700 });
    await cp(path.join(root, 'scripts/backups'), path.join(stage, 'scripts/backups'), { recursive: true });
    await mkdir(path.join(stage, 'docs'), { mode: 0o700 });
    await cp(path.join(root, 'docs/BACKUPS.md'), path.join(stage, 'docs/BACKUPS.md'));
    for (const file of ['firebase.emulator.json', 'firestore.rules', 'storage.rules.emulator', 'package.json', 'package-lock.json']) await cp(path.join(root, file), path.join(stage, file));
    await command('/usr/bin/env', ['npm', 'ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: stage });
    await rename(stage, destination);
    await mkdir(agents, { recursive: true });
    await writeFile(plist, launchAgent(process.execPath, path.join(destination, 'scripts/backups/cli.mjs'), configFile), { mode: 0o600, flag: 'wx' });
    await writeFile(healthPlist, launchAgent(process.execPath, path.join(destination, 'scripts/backups/health-monitor.mjs'), configFile, { health: true }), { mode: 0o600, flag: 'wx' });
    console.log('Runtime y agentes preparados. Revisa config.json, ejecuta el preflight y activa con launchctl según docs/BACKUPS.md.');
  } finally { await trash(stage); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(() => { console.error('No se pudo instalar. Revisa requisitos y directorios en docs/BACKUPS.md; no se activó la tarea.'); process.exitCode = 1; });
