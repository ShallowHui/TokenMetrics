/**
 * Cross-platform local installer for Token Metrics Antigravity plugin.
 *
 * Usage:
 *   node scripts/install.mjs                 # Install/update into ~/.gemini/config/plugins/token-metrics
 *   node scripts/install.mjs --dir <path>    # Install into a custom plugins root directory
 *   node scripts/install.mjs --uninstall     # Remove installed token-metrics directory
 *
 * Strictly copies only runtime plugin files; never reads or edits ~/.gemini/config/config.json.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const RUNTIME_FILES = [
  'plugin.json',
  'README.md',
  'LICENSE',
  'assets/logo.svg',
  'sidecars/token_metrics/sidecar.json',
  'sidecars/token_metrics/package.json',
  'sidecars/token_metrics/main.mjs',
  'sidecars/token_metrics/pricing.mjs',
  'sidecars/token_metrics/parser.mjs',
  'sidecars/token_metrics/index.html',
  'sidecars/token_metrics/styles.css',
  'sidecars/token_metrics/app.js',
];

function parseArgs(argv) {
  let pluginsRoot = join(homedir(), '.gemini', 'config', 'plugins');
  let uninstall = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--uninstall') {
      uninstall = true;
    } else if (arg === '--dir' && argv[i + 1]) {
      pluginsRoot = resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Token Metrics — Local Antigravity Plugin Installer',
          '',
          'Usage:',
          '  node scripts/install.mjs                Install or update in ~/.gemini/config/plugins/token-metrics',
          '  node scripts/install.mjs --dir <path>   Install into a custom plugins directory',
          '  node scripts/install.mjs --uninstall    Remove the installed plugin directory',
        ].join('\n'),
      );
      process.exit(0);
    }
  }
  return { pluginsRoot, uninstall };
}

function main() {
  const { pluginsRoot, uninstall } = parseArgs(process.argv.slice(2));
  const pluginJson = JSON.parse(readFileSync(join(ROOT, 'plugin.json'), 'utf8'));
  const pluginName = pluginJson.name || 'token-metrics';
  const targetDir = join(pluginsRoot, pluginName);

  if (uninstall) {
    if (!existsSync(targetDir)) {
      console.log(`Plugin directory does not exist: ${targetDir}`);
      return;
    }
    rmSync(targetDir, { recursive: true, force: true });
    console.log(`Removed plugin directory: ${targetDir}`);
    console.log('Restart Antigravity if the plugin is still shown in the UI cache.');
    return;
  }

  for (const rel of RUNTIME_FILES) {
    const src = join(ROOT, rel);
    if (!existsSync(src)) {
      throw new Error(`Missing source file: ${rel}`);
    }
    const dst = join(targetDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }

  console.log(`Installed ${pluginJson.displayName || pluginName} v${pluginJson.version}`);
  console.log(`Location: ${targetDir}`);
  console.log('');
  console.log('Next steps:');
  console.log('  1. Open Antigravity -> Plugins -> Installed and confirm "Token Metrics" is enabled.');
  console.log('     (If it does not appear immediately, restart Antigravity once.)');
  console.log('  2. Click the "+" button in the right-hand Side Pane and select "Token Metrics".');
}

main();
