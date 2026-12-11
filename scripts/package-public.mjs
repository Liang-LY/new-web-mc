#!/usr/bin/env node
// Windows x64 public distribution. Builds from the project, never copies its src/data/logs/test-env into the ZIP.
// Usage (from project root): npm run package:public
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { build } from 'esbuild';
import Obfuscator from 'javascript-obfuscator';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const releases = path.join(root, 'public-release');
const pkg = JSON.parse(await fsp.readFile(path.join(root, 'package.json'), 'utf8'));
const runtimeVersion = process.version.slice(1);
const browserParts = /^(?:index|mesher\.worker)-[a-zA-Z0-9_-]+\.js$/;
const vendorParts = /^(?:react|three|zod)-[a-zA-Z0-9_-]+\.js$/;
const yyyyMMddHHmmss = () => new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
}).format(new Date()).replace(/[- :]/g, '');
const name = `new-web-mc-${pkg.version}-win-x64-${yyyyMMddHHmmss()}`;
const output = path.join(releases, name + '.zip');
const digestFile = path.join(releases, name + '.sha256');
const temp = path.join(releases, `.work-${process.pid}`);
const app = path.join(temp, name);
const extracted = path.join(temp, 'unpacked');
const tempZip = path.join(temp, 'candidate.zip');

function run(command, args, cwd = root) {
  return new Promise((resolve, reject) => {
    console.log('>', command, ...args);
    const child = spawn(command, args, { cwd, stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`${command} exited ${code ?? signal}`)));
  });
}
function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (b) => hash.update(b)).on('end', () => resolve(hash.digest('hex')));
  });
}
function obfuscate(input, target, seed, threshold) {
  // These options preserve ESM, public protocol property names, performance-sensitive control flow and DevTools.
  // NOT encryption: recipients can reverse-engineer shipped code; use remote hosting for real code secrecy.
  return Obfuscator.obfuscate(input, {
    target, ignoreImports: true, seed, compact: true,
    identifierNamesGenerator: 'hexadecimal',
    stringArray: true, stringArrayThreshold: threshold, stringArrayEncoding: ['base64'],
    controlFlowFlattening: false, deadCodeInjection: false, renameGlobals: false,
    renameProperties: false, selfDefending: false, debugProtection: false,
    disableConsoleOutput: false, sourceMap: false,
  }).getObfuscatedCode();
}
async function buildBackend() {
  const result = await build({
    entryPoints: [path.join(root, 'src/server/main.ts')], bundle: true, platform: 'node',
    format: 'esm', target: `node${runtimeVersion.split('.').slice(0, 2).join('.')}`,
    packages: 'external', minify: true, treeShaking: true, legalComments: 'none',
    sourcemap: false, write: false, metafile: true, outfile: path.join(app, 'bin/server/main.mjs'),
  });
  if (result.outputFiles?.length !== 1) throw new Error('backend build did not produce exactly one output');
  for (const file of Object.keys(result.metafile.inputs)) {
    // All own code must be bundled; never accidentally import a dev/test module in a public binary.
    const rel = path.relative(root, path.resolve(root, file)).replaceAll('\\', '/');
    if (!rel.startsWith('src/server/') && !rel.startsWith('src/shared/')) throw new Error(`unexpected backend input: ${file}`);
  }
  const out = path.join(app, 'bin/server/main.mjs');
  await fsp.mkdir(path.dirname(out), { recursive: true });
  const protectedCode = obfuscate(result.outputFiles[0].text, 'node', 11220024, 0.40);
  if (protectedCode.includes('sourceMappingURL')) throw new Error('backend source map reference found');
  await fsp.writeFile(out, protectedCode);
  // The one runtime JSON loaded through createRequire('./vanilla-lang-keys.json') stays alongside the bundle.
  // Contains only translation KEYS, not Mojang's game assets, passwords or user language packs.
  await fsp.copyFile(path.join(root, 'src/server/resources/vanilla-lang-keys.json'), path.join(app, 'bin/server/vanilla-lang-keys.json'));
  // Built-in vanilla resources (Minecraft 1.7.10 + 1.12.2 textures, models, GUI images, en_us/zh_cn language) ARE
  // Mojang's assets: bundled at the project owner's explicit request (licenses/MOJANG-ASSETS-NOTICE.txt). Only the
  // asset subset made by scripts/build-vanilla-builtin.ts (no game code). PACKAGE_NO_VANILLA=1 leaves them out.
  if (process.env.PACKAGE_NO_VANILLA !== '1') {
    const src = path.join(root, 'builtin/vanilla');
    const files = (await fsp.readdir(src)).filter((f) => /\.json\.gz$|^manifest\.json$/.test(f));
    if (!files.some((f) => f.endsWith('.json.gz'))) throw new Error('builtin/vanilla has no packs: run node --import tsx scripts/build-vanilla-builtin.ts first (or set PACKAGE_NO_VANILLA=1)');
    await fsp.mkdir(path.join(app, 'builtin/vanilla'), { recursive: true });
    for (const f of files) await fsp.copyFile(path.join(src, f), path.join(app, 'builtin/vanilla', f));
    await fsp.mkdir(path.join(app, 'licenses'), { recursive: true });
    await fsp.writeFile(path.join(app, 'licenses/MOJANG-ASSETS-NOTICE.txt'), 'builtin/vanilla contains Minecraft textures, models, GUI images and language files (1.7.10, 1.12.2) downloaded from the official Mojang servers (SHA-1 checked, see builtin/vanilla/manifest.json). They are the property of Mojang Studios / Microsoft, are not covered by this project\'s licence and are included at the project owner\'s request.\nNOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.\n');
    console.log(`Built-in vanilla resources: ${files.length} files.`);
  }
  console.log(`Backend: ${result.outputFiles[0].text.length} bytes bundled -> ${protectedCode.length} bytes protected.`);
}
async function buildFrontend() {
  const dest = path.join(app, 'dist');
  await fsp.cp(path.join(root, 'dist'), dest, { recursive: true, force: false, errorOnExist: true });
  const assets = await fsp.readdir(path.join(dest, 'assets'));
  let appChunks = 0;
  for (const file of assets) {
    if (file.endsWith('.map')) throw new Error(`frontend source map in build: ${file}`);
    if (!file.endsWith('.js')) continue;
    if (vendorParts.test(file)) continue; // third-party browser bundles: already Vite-minified
    if (!browserParts.test(file)) throw new Error(`unexpected frontend JS chunk: ${file}`);
    const p = path.join(dest, 'assets', file);
    const s = await fsp.readFile(p, 'utf8');
    const protectedCode = obfuscate(s, 'browser', 11220025, 0.25);
    if (protectedCode.includes('sourceMappingURL')) throw new Error(`frontend source map reference: ${file}`);
    await fsp.writeFile(p, protectedCode);
    appChunks++;
    console.log(`Browser chunk ${file}: ${s.length} -> ${protectedCode.length} bytes protected.`);
  }
  if (appChunks !== 2) throw new Error(`expected app and mesher worker JS chunks, got ${appChunks}`);
  const html = await fsp.readFile(path.join(dest, 'index.html'), 'utf8');
  if (!html.includes('/assets/index-') || html.includes('sourceMappingURL')) throw new Error('unexpected frontend entry');
}
async function licenseReport() {
  const lines = ['DEPENDENCIES (runtime npm packages as installed from package-lock.json)',
    'Each license text packaged by npm remains in its own node_modules/<package>/LICENSE* if present.',
    'The license of the bundled node.exe is in licenses/Node-LICENSE.',
    'If a published tarball omits a license file, its package.json SPDX identifier and author appear below;',
    'standard MIT permission text is in licenses/MIT-LICENSE for any MIT package without its own file.', '',
  ];
  const missing = [];
  async function scan(nm) {
    for (const e of await fsp.readdir(nm, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      if (e.name.startsWith('@')) {
        for (const scoped of await fsp.readdir(path.join(nm, e.name), { withFileTypes: true })) {
          if (scoped.isDirectory()) await one(path.join(nm, e.name, scoped.name));
        }
      } else await one(path.join(nm, e.name));
    }
  }
  async function one(dir) {
    const json = path.join(dir, 'package.json');
    if (!fs.existsSync(json)) throw new Error(`npm installed package without package.json: ${dir}`);
    const d = JSON.parse(await fsp.readFile(json, 'utf8'));
    const licenseFiles = (await fsp.readdir(dir)).filter((s) => /^(?:LICEN[CS]E|COPYING)(?:\.|$)/i.test(s));
    const license = typeof d.license === 'string' ? d.license : JSON.stringify(d.license ?? 'UNSPECIFIED');
    lines.push(`${d.name}@${d.version} | ${license} | ${d.author?.name || d.author || 'see upstream'} | ${licenseFiles.join(', ') || '(not provided in npm tarball)'}`);
    if (!licenseFiles.length) missing.push(`${d.name}@${d.version}: ${license}`);
    const nested = path.join(dir, 'node_modules');
    if (fs.existsSync(nested)) await scan(nested);
  }
  await scan(path.join(app, 'node_modules'));
  await fsp.mkdir(path.join(app, 'licenses'), { recursive: true });
  const nodeLicense = path.join(root, `scripts/release-licenses/node-v${runtimeVersion}-LICENSE`);
  if (!fs.existsSync(nodeLicense)) throw new Error(`Missing Node ${runtimeVersion} license: fetch the official LICENSE for the exact installed Node version into ${nodeLicense}`);
  if (!(await fsp.readFile(nodeLicense, 'utf8')).startsWith('Node.js is licensed for use as follows:')) throw new Error('unexpected Node license');
  await fsp.copyFile(nodeLicense, path.join(app, 'licenses/Node-LICENSE'));
  // Generic text is only a fallback; original package license files remain present and authoritative.
  await fsp.writeFile(path.join(app, 'licenses/MIT-LICENSE'), `For packages whose npm tarball declares MIT but omits LICENSE (see DEPENDENCIES.txt),\nCopyright (c) their respective authors/contributors (see DEPENDENCIES.txt).\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software and associated documentation files (the \"Software\"), to deal\nin the Software without restriction, including without limitation the rights\nto use, copy, modify, merge, publish, distribute, sublicense, and/or sell\ncopies of the Software, and to permit persons to whom the Software is\nfurnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all\ncopies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\nIMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\nFITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\nAUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER\nLIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,\nOUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE\nSOFTWARE.\n`);
  await fsp.writeFile(path.join(app, 'licenses/BSD-vec3.txt'), `vec3@0.1.10 declares legacy \"BSD\" in its npm package.json but omits a license file.\nThe following standard BSD 3-Clause terms are included with the copyright holder's name as a conservative notice;\nupstream did not supply a precise clause variant in the published package.\n\nCopyright (c) Andrew Kelley and contributors\nAll rights reserved.\n\nRedistribution and use in source and binary forms, with or without modification,\nare permitted provided that the following conditions are met:\n\n1. Redistributions of source code must retain the above copyright notice, this\n   list of conditions and the following disclaimer.\n2. Redistributions in binary form must reproduce the above copyright notice,\n   this list of conditions and the following disclaimer in the documentation\n   and/or other materials provided with the distribution.\n3. Neither the name of the copyright holder nor the names of its contributors\n   may be used to endorse or promote products derived from this software\n   without specific prior written permission.\n\nTHIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS \"AS IS\"\nAND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE\nIMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE\nDISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE\nFOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL\nDAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR\nSERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER\nCAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,\nOR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE\nOF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.\n`);
  lines.push('', 'Note: vec3@0.1.10 declares legacy BSD (no license file); see BSD-vec3.txt for a conservative BSD 3-Clause notice.',
    'railroad-diagrams@1.0.0 declares CC0-1.0 and confirms it in its included README.md;',
    'public-domain dedication: https://creativecommons.org/publicdomain/zero/1.0/');
  await fsp.writeFile(path.join(app, 'licenses/DEPENDENCIES.txt'), lines.join('\n') + '\n');
  if (missing.some((s) => !s.endsWith(': MIT') && s !== 'vec3@0.1.10: BSD' && s !== 'railroad-diagrams@1.0.0: CC0-1.0')) {
    throw new Error(`Other package without an included license text; inspect before distribution: ${missing.join(', ')}`);
  }
  console.log(`Licenses: ${lines.length - 10} runtime packages; missing original license files: ${missing.join(', ') || 'none'}`);
}

let created = false;
try {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('This package includes the installed Windows x64 Node runtime; build it on the Windows x64 PC.');
  await fsp.mkdir(releases, { recursive: true });
  for (const p of [temp, output, digestFile]) if (fs.existsSync(p)) throw new Error(`refusing to overwrite existing path: ${p}`);
  await fsp.mkdir(temp);
  created = true;
  console.log('Public release build:', name, 'under', releases);
  // Always build the source first; production Vite minifies own and third-party browser chunks. Never ship source maps.
  await run('cmd.exe', ['/d', '/s', '/c', 'npm run build']);
  await fsp.mkdir(app, { recursive: true });
  await fsp.copyFile(path.join(root, 'package.json'), path.join(app, 'package.json'));
  await fsp.copyFile(path.join(root, 'package-lock.json'), path.join(app, 'package-lock.json'));
  await run('cmd.exe', ['/d', '/s', '/c', 'npm ci --omit=dev --ignore-scripts --no-audit --no-fund --prefer-offline'], app);
  // Discard the source project's npm scripts, dev deps and lockfile; the runtime does not execute npm.
  await fsp.writeFile(path.join(app, 'package.json'), JSON.stringify({ name: 'new-web-mc-runtime', version: pkg.version, private: true, type: 'module' }, null, 2) + '\n');
  await fsp.rm(path.join(app, 'package-lock.json'));
  await fsp.copyFile(process.execPath, path.join(app, 'node.exe'));
  // cmd.exe expects CRLF batch files; our source is LF for portable editing.
  await fsp.writeFile(path.join(app, 'START.cmd'), (await fsp.readFile(path.join(root, 'scripts/release-start.cmd'), 'utf8')).replace(/\r?\n/g, '\r\n'));
  await fsp.copyFile(path.join(root, 'scripts/release-readme.txt'), path.join(app, 'README.txt'));
  await fsp.copyFile(path.join(root, '.env.example'), path.join(app, '.env.example'));
  await buildBackend();
  await buildFrontend();
  await licenseReport();
  await run('python3', ['scripts/release-zip.py', app, tempZip], root);
  // Test a fresh extraction, using only the bundled node.exe/dependencies/UI. The protocol sim + fake site
  // are spun up from developer sources in the test process; they are NOT placed into the public ZIP.
  await run('python3', ['-c', 'import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', tempZip, extracted], root);
  await run(process.execPath, ['--import', 'tsx', 'scripts/smoke-public.mjs', path.join(extracted, name)], root);
  const sha = await hashFile(tempZip);
  await fsp.rename(tempZip, output);
  await fsp.writeFile(digestFile, `${sha}  ${path.basename(output)}\n`, { flag: 'wx' });
  console.log(`READY: ${output}\nSHA256: ${sha}`);
} catch (e) {
  console.error('PUBLIC RELEASE FAILED:', e);
  process.exitCode = 1;
} finally {
  if (created) await fsp.rm(temp, { recursive: true, force: true });
}
