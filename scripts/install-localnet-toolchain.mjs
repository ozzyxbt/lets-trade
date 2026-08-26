import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const VERSION = '2.3.0';
const ASSET = 'solana-release-aarch64-apple-darwin.tar.bz2';
const EXPECTED_SHA256 = 'dad301dc7b77a93093efc921c602b05397ec8f8c35195940417b3dcc28124d74';
const DOWNLOAD_URL = `https://github.com/anza-xyz/agave/releases/download/v${VERSION}/${ASSET}`;
const repositoryRoot = process.cwd();
const downloadDirectory = path.join(
  repositoryRoot,
  '.local',
  'tooling',
  `agave-v${VERSION}-download`,
);
const archivePath = path.join(downloadDirectory, ASSET);
const installDirectory = path.join(repositoryRoot, '.local', 'tooling', `agave-v${VERSION}`);
const validatorPath = path.join(installDirectory, 'bin', 'solana-test-validator');

if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  throw new Error(
    'This helper installs only the pinned official macOS arm64 Agave bundle. Set DESK_SOLANA_BIN_DIR to an existing Agave 2.3.0 installation on other hosts.',
  );
}

try {
  await access(validatorPath, fsConstants.X_OK);
  const { stdout, stderr } = await exec(validatorPath, ['--version']);
  const observed = `${stdout}${stderr}`.trim();
  if (observed.includes(VERSION)) {
    console.info(`Agave ${VERSION} is already installed at .local/tooling/agave-v${VERSION}.`);
    process.exitCode = 0;
  } else {
    throw new Error(`Unexpected existing validator version: ${observed}`);
  }
} catch (error) {
  if (error instanceof Error && error.message.startsWith('Unexpected existing')) throw error;
  await mkdir(downloadDirectory, { recursive: true });
  console.info(`Downloading official Agave v${VERSION} arm64 bundle...`);
  const response = await fetch(DOWNLOAD_URL, { redirect: 'follow' });
  if (!response.ok) throw new Error(`Agave download failed with HTTP ${response.status}.`);
  const archive = new Uint8Array(await response.arrayBuffer());
  const actualSha256 = createHash('sha256').update(archive).digest('hex');
  if (actualSha256 !== EXPECTED_SHA256) {
    throw new Error(
      `Agave archive checksum mismatch: expected ${EXPECTED_SHA256}, observed ${actualSha256}.`,
    );
  }
  await writeFile(archivePath, archive, { mode: 0o600 });
  await rm(installDirectory, { recursive: true, force: true });
  await mkdir(installDirectory, { recursive: true });
  await exec('tar', ['-xjf', archivePath, '--strip-components=1', '-C', installDirectory]);
  const { stdout, stderr } = await exec(validatorPath, ['--version']);
  const observed = `${stdout}${stderr}`.trim();
  if (!observed.includes(VERSION)) {
    throw new Error(`Installed validator version is not ${VERSION}: ${observed}`);
  }
  console.info(`Installed checksum-verified Agave ${VERSION} at .local/tooling/agave-v${VERSION}.`);
}
