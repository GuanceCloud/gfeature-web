import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const packageDir = resolve(process.argv[2] ?? '.');
const metadata = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
const temporary = await mkdtemp(join(tmpdir(), 'gfeature-package-'));

try {
  const packed = JSON.parse(execFileSync('npm', [
    'pack', '--json', '--pack-destination', temporary,
  ], { cwd: packageDir, encoding: 'utf8' }));
  // npm 10 returns an array; npm 12 keys pack results by package name.
  const entry = Array.isArray(packed)
    ? packed.find((item) => item.name === metadata.name)
    : packed?.[metadata.name];
  if (typeof entry?.filename !== 'string' || !entry.filename) {
    throw new Error(`npm pack did not report a tarball filename for ${metadata.name}`);
  }
  // Standalone exports ship the setup guide linked from their README.
  const readme = await readFile(join(packageDir, 'README.md'), 'utf8');
  if (readme.includes('](docs/sdk-setup.md#') && !entry.files?.some(({ path }) => path === 'docs/sdk-setup.md')) {
    throw new Error('SDK setup guide is missing from the packed archive');
  }
  const tarball = join(temporary, entry.filename);
  const dependencies = { [metadata.name]: `file:${tarball}` };
  for (const name of Object.keys({ ...metadata.dependencies, ...metadata.peerDependencies })) {
    if (metadata.peerDependenciesMeta?.[name]?.optional) continue;
    const local = join(packageDir, 'node_modules', ...name.split('/'));
    dependencies[name] = `file:${local}`;
  }
  const consumer = join(temporary, 'consumer');
  await mkdir(consumer);
  await writeFile(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies }));
  await writeFile(join(consumer, 'smoke.mjs'), `
    import { Snapshot, VERSION } from ${JSON.stringify(metadata.name)};
    const snapshot = new Snapshot({
      schemaVersion: 1, evaluatorVersion: 1, project: 'package', environment: 'test', revision: 1,
      flags: { enabled: { key: 'enabled', type: 'boolean', enabled: true, offVariant: 'on', variants: { on: true } } },
    });
    const result = snapshot.evaluate('enabled', false, {});
    if (VERSION !== ${JSON.stringify(metadata.version)} || result.value !== true) throw new Error('installed package smoke failed');
  `);
  execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false'], {
    cwd: consumer, stdio: 'inherit',
  });
  execFileSync(process.execPath, ['smoke.mjs'], { cwd: consumer, stdio: 'inherit' });
  process.stdout.write(`${metadata.name} installed tarball smoke passed\n`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
