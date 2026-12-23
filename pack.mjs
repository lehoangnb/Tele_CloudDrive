// Makes release/install.sh: the installer with the built app attached. Copy it to a server and run `sudo bash install.sh`.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const out = 'release/install.sh';
// ustar keeps Windows' tar from adding headers that GNU tar warns about.
const archive = execFileSync('tar', ['--format=ustar', '-czf', '-', 'dist', 'deploy/clouddrive.service'], {
  maxBuffer: 1024 ** 3,
  stdio: ['ignore', 'pipe', 'inherit'],
});
const script = readFileSync('install.sh', 'utf8').replaceAll('\r\n', '\n');
const file = Buffer.concat([Buffer.from(`${script}\n__ARCHIVE__\n`), archive]);
rmSync('release', { recursive: true, force: true });
mkdirSync('release');
writeFileSync(out, file, { mode: 0o755 });
console.log(`\n  ${out}  ${(file.length / 1024 / 1024).toFixed(1)}mb`);
