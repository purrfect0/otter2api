import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanupOrphanUploads, cleanupUploadStage, readStagedChunk, stageFiles } from '../src/uploads.mjs';

test('stages valid files asynchronously, computes sha256, serves chunks, and cleans up safely', async t => {
  const root = await mkdtemp(join(tmpdir(), 'otter2api-uploads-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceDir = join(root, 'source');
  const uploadsDir = join(root, 'uploads');
  await mkdir(sourceDir, { recursive: true });

  const pngPath = join(sourceDir, 'Shot.PNG');
  const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(1024, 0x41)]);
  const mdPath = join(sourceDir, 'notes.md');
  const mdBytes = Buffer.from('# Design Review\nCheck header contrast.\n', 'utf8');
  await writeFile(pngPath, pngBytes);
  await writeFile(mdPath, mdBytes);

  const staged = await stageFiles([pngPath, mdPath], uploadsDir, 'stage-1', { allowedRoots: [sourceDir] });
  assert.equal(staged.attachments.length, 2);
  assert.deepEqual(staged.attachments[0], {
    id: 'f1',
    name: 'Shot.PNG',
    mime: 'image/png',
    size: pngBytes.length,
    sha256: createHash('sha256').update(pngBytes).digest('hex'),
    stored_name: 'f1.png',
  });
  assert.equal(staged.attachments[1].mime, 'text/markdown');

  const c1 = await readStagedChunk(uploadsDir, 'stage-1', 'f1.png', 0, 512);
  assert.equal(c1.eof, false);
  const c2 = await readStagedChunk(uploadsDir, 'stage-1', 'f1.png', 512, 1024);
  assert.equal(c2.eof, true);
  const reassembled = Buffer.concat([Buffer.from(c1.data_b64, 'base64'), Buffer.from(c2.data_b64, 'base64')]);
  assert.deepEqual(reassembled, pngBytes);

  await cleanupOrphanUploads(uploadsDir, new Set(['other-stage']));
  await assert.rejects(access(join(uploadsDir, 'stage-1')));
  await cleanupUploadStage(uploadsDir, 'stage-1');
});

test('rejects unsafe paths, disallowed extensions, blocked roots, empty files, and oversized files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'otter2api-uploads-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceDir = join(root, 'source');
  const blockedDir = join(root, 'runtime');
  const uploadsDir = join(root, 'uploads');
  await mkdir(sourceDir, { recursive: true });
  await mkdir(blockedDir, { recursive: true });

  const gifFile = join(sourceDir, 'anim.gif');
  const emptyFile = join(sourceDir, 'empty.png');
  const blockedFile = join(blockedDir, 'secret.txt');
  const existingMd = join(sourceDir, 'notes.md');
  const validOutsideRoot = join(root, 'outside.md');
  const bigPdf = join(sourceDir, 'huge.pdf');
  await writeFile(gifFile, 'GIF89a');
  await writeFile(emptyFile, '');
  await writeFile(blockedFile, 'secret');
  await writeFile(existingMd, '# ok\n');
  await writeFile(validOutsideRoot, 'outside');
  await writeFile(bigPdf, '%PDF-1.4\n');
  await truncate(bigPdf, 26 * 1024 * 1024);

  const badPaths = [
    'relative/file.png',
    '\\\\server\\share\\file.png',
    '//server/share/file.png',
    '\\\\?\\C:\\file.png',
    gifFile,
    emptyFile,
    blockedFile,
  ];
  if (process.platform === 'win32') {
    badPaths.push(
      join(sourceDir, 'CON.txt'),
      join(sourceDir, 'CONIN$.txt'),
      `${existingMd}:secret.md`,
    );
  }

  for (const badPath of badPaths) {
    await assert.rejects(
      stageFiles([badPath], uploadsDir, 'bad-stage', { blockedRoots: [blockedDir] }),
      err => ['invalid_file', 'unsupported_file_type'].includes(err.code),
      `Expected rejection for ${badPath}`,
    );
  }

  await assert.rejects(
    stageFiles([validOutsideRoot], uploadsDir, 'root-stage', { allowedRoots: [sourceDir] }),
    err => err.code === 'invalid_file',
  );

  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  await assert.rejects(
    stageFiles([bigPdf], uploadsDir, 'big-stage'),
    err => err.code === 'file_too_large',
  );
  await assert.rejects(access(join(uploadsDir, 'big-stage')));

  // Verify mid-limit failure via maxFileBytes override emits no unhandledRejection and removes stage dir
  const mediumFile = join(sourceDir, 'medium.txt');
  await writeFile(mediumFile, 'x'.repeat(1024));
  await assert.rejects(
    stageFiles([mediumFile], uploadsDir, 'limit-stage', { maxFileBytes: 512 }),
    err => err.code === 'file_too_large',
  );
  await assert.rejects(access(join(uploadsDir, 'limit-stage')));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(unhandled, 0);
});
