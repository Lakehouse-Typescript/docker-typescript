import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { filePacketCodec, grpcFrame, grpcMessages } from '../dist/daemon/buildkit-codec.js';
import { receiveBuildkitFiles, sendBuildkitBytes, sendBuildkitFiles } from '../dist/daemon/buildkit-files.js';

async function fixture(t, packets, status = '0', waitForRequest = false) {
  const root = await mkdtemp(join(tmpdir(), 'docker-ts-filesync-errors-'));
  const server = createServer();
  server.on('stream', (stream) => {
    stream.on('error', () => undefined);
    stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
    const respond = () => {
      for (const packet of packets) {stream.write(grpcFrame(filePacketCodec.responseSerialize(packet)));}
      stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': status }));
      stream.end();
    };
    if (waitForRequest) {
      void (async () => {
        let responded = false;
        for await (const message of grpcMessages(stream)) {
          const packet = filePacketCodec.requestDeserialize(message);
          if (!responded && !packet.stat && !packet.type) {respond(); responded = true;}
        }
      })().catch(() => undefined);
    } else {respond();}
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const connection = connect('http://127.0.0.1:' + server.address().port);
  t.after(async () => {
    connection.destroy();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  return { connection, root };
}

test('BuildKit file sync reports remote errors and incomplete transfers', { timeout: 10000 }, async (t) => {
  const failed = await fixture(t, [{ type: 4, data: Buffer.from('source unavailable') }]);
  await assert.rejects(receiveBuildkitFiles(failed.connection, 'context', failed.root), /source unavailable/);
  const incomplete = await fixture(t, [], '13');
  await assert.rejects(receiveBuildkitFiles(incomplete.connection, 'context', incomplete.root), /did not complete \(gRPC 13\)/);
  const output = await fixture(t, [{ type: 4, data: Buffer.from('output unavailable') }], '0', true);
  await assert.rejects(sendBuildkitFiles(output.connection, output.root, 0), /output unavailable/);
});

test('BuildKit file sync reports duplicate entries and unexpected file data', { timeout: 10000 }, async (t) => {
  const duplicate = await fixture(t, [{ stat: { path: 'file', mode: 0o644 } }, { stat: { path: 'file', mode: 0o644 } }]);
  await assert.rejects(receiveBuildkitFiles(duplicate.connection, 'context', duplicate.root), /Duplicate build context path/);
  const missing = await fixture(t, [{ type: 2, id: 10, data: Buffer.from('data') }]);
  await assert.rejects(receiveBuildkitFiles(missing.connection, 'context', missing.root), /Invalid build context file response/);
  const unsafe = await fixture(t, [{ stat: { path: '../escape', mode: 0o644 } }]);
  await assert.rejects(receiveBuildkitFiles(unsafe.connection, 'context', unsafe.root), /Invalid build context path/);
  const unsupported = await fixture(t, [{ stat: { path: 'device', mode: 0x04000000 } }]);
  await assert.rejects(receiveBuildkitFiles(unsupported.connection, 'context', unsupported.root), /Unsupported build context file type/);
});

test('BuildKit file sync rejects invalid exporter requests and incomplete transfers', { timeout: 10000 }, async (t) => {
  const invalid = await fixture(t, [{ type: 1, id: 10 }], '0', true);
  await assert.rejects(sendBuildkitFiles(invalid.connection, invalid.root, 0), /Invalid build output file request/);
  const incomplete = await fixture(t, [], '0', true);
  await assert.rejects(sendBuildkitFiles(incomplete.connection, incomplete.root, 0), /Build output transfer did not complete/);
});

test('BuildKit file sync handles signals already aborted before transfer starts', { timeout: 10000 }, async (t) => {
  const controller = new AbortController();
  controller.abort();
  const output = await fixture(t, [], '0', true);
  await assert.rejects(sendBuildkitFiles(output.connection, output.root, 0, controller.signal), /Build output connection closed/);
  const bytes = await fixture(t, [], '0', true);
  await assert.rejects(sendBuildkitBytes(bytes.connection, ['x'], 0, controller.signal));
  const input = await fixture(t, [], '0', true);
  await assert.rejects(receiveBuildkitFiles(input.connection, 'context', input.root, [], controller.signal));
});
