/**
 * scripts/install-stockfish.sh (GitHub issue #63), offline: a stand-in release archive (a tiny
 * program that answers the UCI handshake) is installed with --archive and --sha256, so the
 * checksum check, the unpacking and the read-only install are tested without downloading
 * Stockfish. The real download is installed by the engine-tests workflow.
 *
 * Linux only (the script is): skipped on Windows and macOS.
 */
import { afterEach, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../scripts/install-stockfish.sh', import.meta.url));
const onLinux = process.platform === 'linux' ? describe : describe.skip;

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) {
    // The install is read-only on purpose: make it writable again to remove it.
    spawnSync('chmod', ['-R', 'u+w', folder]);
    rmSync(folder, { recursive: true, force: true });
  }
});

function tempFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'sf-install-'));
  folders.push(folder);
  return folder;
}

/** A .tar.gz shaped like a release: stockfish/stockfish answers "uciok". Returns it and its hash. */
function fakeRelease(): { archive: string; sha256: string } {
  const folder = tempFolder();
  const release = join(folder, 'release', 'stockfish');
  mkdirSync(release, { recursive: true });
  const engine = join(release, 'stockfish');
  writeFileSync(
    engine,
    '#!/bin/sh\nwhile read line; do [ "$line" = uci ] && echo uciok; [ "$line" = quit ] && exit 0; done\n',
  );
  chmodSync(engine, 0o755);
  const archive = join(folder, 'release.tar.gz');
  const tar = spawnSync('tar', ['-czf', archive, '-C', join(folder, 'release'), 'stockfish']);
  expect(tar.status).toBe(0);
  const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
  return { archive, sha256 };
}

function install(...args: string[]) {
  const run = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8' });
  return { status: run.status, out: run.stdout.trim(), err: run.stderr };
}

onLinux('install-stockfish.sh', () => {
  it('a file with the wrong checksum is refused, and nothing is installed', () => {
    const { archive } = fakeRelease();
    const prefix = tempFolder();

    const run = install('--prefix', prefix, '--archive', archive, '--sha256', '0'.repeat(64));

    expect(run.status).not.toBe(0);
    expect(run.err).toContain('checksum mismatch');
    expect(run.err).toContain('Nothing was installed');
    expect(existsSync(join(prefix, '19'))).toBe(false);
  });

  it('the pinned checksum is the default: a file that is not the real release is refused', () => {
    const { archive } = fakeRelease();
    const prefix = tempFolder();

    const run = install('--prefix', prefix, '--archive', archive);

    expect(run.status).not.toBe(0);
    expect(run.err).toContain('checksum mismatch');
  });

  it('the right checksum: installed read-only under <prefix>/<version>, the path printed last', () => {
    const { archive, sha256 } = fakeRelease();
    const prefix = tempFolder();

    const run = install('--prefix', prefix, '--archive', archive, '--sha256', sha256);

    expect(run.status).toBe(0);
    expect(run.out.split('\n').at(-1)).toBe(join(prefix, '19', 'stockfish', 'stockfish'));
    const mode = statSync(join(prefix, '19', 'stockfish', 'stockfish')).mode;
    expect(mode & 0o222).toBe(0); // nobody can write it
    expect(mode & 0o111).not.toBe(0); // everyone can run it
  });

  it('run again: the installed engine is checked and its path printed, nothing downloaded', () => {
    const { archive, sha256 } = fakeRelease();
    const prefix = tempFolder();
    install('--prefix', prefix, '--archive', archive, '--sha256', sha256);

    // No --archive: it would try to download if it didn't see the install.
    const again = install('--prefix', prefix);

    expect(again.status).toBe(0);
    expect(again.err).toContain('already installed');
    expect(again.out).toBe(join(prefix, '19', 'stockfish', 'stockfish'));
  });

  it('an archive without an engine is refused', () => {
    const folder = tempFolder();
    writeFileSync(join(folder, 'README'), 'no engine here');
    const archive = join(folder, 'empty.tar.gz');
    spawnSync('tar', ['-czf', archive, '-C', folder, 'README']);
    const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');

    const run = install('--prefix', tempFolder(), '--archive', archive, '--sha256', sha256);

    expect(run.status).not.toBe(0);
    expect(run.err).toContain('no stockfish program');
  });

  it('unknown options are refused', () => {
    const run = install('--version');
    expect(run.status).not.toBe(0);
    expect(run.err).toContain('unknown option');
  });
});
