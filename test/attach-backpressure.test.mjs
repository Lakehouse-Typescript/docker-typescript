import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createEngineRequestHandler, createEngineUpgradeHandler } from '../dist/daemon/routes.js';

test('Attach streams release blocked writes when the client disconnects', { timeout: 5000 }, async () => {
  for (const upgraded of [false, true]) {
    let finish;
    const completed = new Promise((resolve) => {finish = resolve;});
    class Connection extends EventEmitter {
      destroyed = false;
      writableEnded = false;
      writes = 0;
      setHeader() {}
      flushHeaders() {}
      pause() {}
      write() {
        this.writes++;
        if (upgraded && this.writes === 1) {return true;}
        queueMicrotask(() => {this.destroyed = true; this.emit('close');});
        return false;
      }
      destroy(error) {this.destroyed = true; finish({ error });}
      end() {this.writableEnded = true;}
    }
    const connection = new Connection();
    const containers = {
      async prepareAttach() {
        return {
          contentType: 'application/vnd.docker.raw-stream',
          async run(_input, write, signal) {
            await write(Buffer.from('output'));
            finish({ aborted: signal.aborted });
          },
        };
      },
    };
    const request = Object.assign(new EventEmitter(), {
      method: 'POST', url: '/containers/example/attach', headers: { upgrade: 'tcp' },
    });
    if (upgraded) {createEngineUpgradeHandler(containers, {}, {})(request, connection, Buffer.alloc(0));}
    else {createEngineRequestHandler({}, {}, {}, containers, {}, {}, {}, {}, {})(request, connection);}
    assert.deepEqual(await completed, { aborted: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(connection.listenerCount('drain'), 0);
    assert.equal(request.listenerCount('aborted'), 0);
  }
});
