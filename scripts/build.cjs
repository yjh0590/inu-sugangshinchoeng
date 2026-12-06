const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
execFileSync(process.execPath, [
  require.resolve('tailwindcss/lib/cli.js'),
  '-c', 'tailwind.config.cjs', '-i', 'src/input.css',
  '-o', 'assets/styles.css', '--minify',
], { cwd: root, stdio: 'inherit' });
const supabaseRoot = path.dirname(require.resolve('@supabase/supabase-js/package.json'));
fs.copyFileSync(path.join(supabaseRoot, 'dist/umd/supabase.js'), path.join(root, 'assets/supabase.js'));
fs.copyFileSync(path.join(supabaseRoot, 'LICENSE'), path.join(root, 'assets/supabase.LICENSE'));
