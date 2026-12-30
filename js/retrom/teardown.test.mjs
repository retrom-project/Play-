import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {contentAbi, contractSha256, discDevice} from './disc-device.mjs';

function createClock() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();
  const setTimer = (fn, ms = 0) => {
    const id = nextId++;
    timers.set(id, {fn, at: now + Math.max(0, Number(ms) || 0)});
    return id;
  };
  const clearTimer = id => {timers.delete(id);};
  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };
  const advance = async ms => {
    const target = now + ms;
    while (true) {
      let earliestId = null;
      let earliestAt = Infinity;
      for (const [id, entry] of timers) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId);
      timers.delete(earliestId);
      now = Math.max(now, entry.at);
      entry.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  };
  return {now: () => now, setTimeout: setTimer, clearTimeout: clearTimer, advance, flushMicrotasks};
}

async function createPlayHarness({clock, pollImpl, readIntoImpl, framesFn = () => 1, audioCloseHang = false} = {}) {
  const requests = [];
  const failures = [];
  const events = [];
  let terminated = 0;
  let nativeModule = null;
  let onAbortCb = null;
  let opBusy = false;
  let workerErrorThrown = false;
  const fakeWorker = {
    onerror(e) {
      workerErrorThrown = true;
      throw e;
    },
    onmessage() {},
    terminate() {},
  };

  const factory = async opts => {
    onAbortCb = opts.onAbort;
    const mod = {
      HEAPU8: new Uint8Array(65536),
      FS: {mkdirTree() {}, unlink() {}},
      PThread: {
        runningWorkers: [fakeWorker],
        unusedWorkers: [],
        pthreads: {1: fakeWorker},
        terminateAllThreads() {
          events.push('terminateAllThreads');
          terminated += 1;
          this.runningWorkers = [];
          this.unusedWorkers = [];
          this.pthreads = {};
        },
      },
      AL: {
        contexts: {
          1: {
            audioCtx: {
              close: () => audioCloseHang ? new Promise(() => {}) : Promise.resolve(),
            },
          },
        },
      },
      ccall() {},
      retromConfigure() {},
      retromRequest(op, path) {
        if (opBusy) throw Error('PLAY_OPERATION_BUSY');
        opBusy = true;
        requests.push({op, path});
      },
      retromPoll() {
        const res = pollImpl ? pollImpl(requests.at(-1)) : 1;
        if (res !== 0) opBusy = false;
        return res;
      },
      getFrames: () => framesFn(),
    };
    nativeModule = mod;
    return mod;
  };

  const context = vm.createContext({
    URL,
    Uint8Array,
    TextDecoder,
    Error,
    Object,
    Promise,
    performance: {now: () => clock.now()},
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  const native = new vm.SyntheticModule(['default'], function () {
    this.setExport('default', factory);
  }, {context});
  const source = await readFile(new URL('./play-retrom.mjs', import.meta.url), 'utf8');
  const mod = new vm.SourceTextModule(source, {
    context,
    initializeImportMeta: meta => {meta.url = 'https://core.test/play-retrom.mjs';},
    importModuleDynamically: async () => {
      await native.link(() => {});
      await native.evaluate();
      return native;
    },
  });
  await mod.link(specifier => {
    if (specifier.includes('disc')) {
      return new vm.SyntheticModule(['contentAbi', 'contractSha256', 'discDevice'], function () {
        this.setExport('contentAbi', contentAbi);
        this.setExport('contractSha256', contractSha256);
        this.setExport('discDevice', discDevice);
      }, {context});
    }
    if (specifier.includes('input')) {
      return new vm.SyntheticModule(['bindInput'], function () {
        this.setExport('bindInput', () => ({pause() {}, resume() {}, stop() {}}));
      }, {context});
    }
    return new vm.SyntheticModule(
      ['MAX_CHECKPOINT_BYTES', 'captureFiles', 'restoreFiles', 'encodeCheckpoint', 'decodeCheckpoint'],
      function () {
        this.setExport('MAX_CHECKPOINT_BYTES', 268435456);
        this.setExport('captureFiles', () => new Map());
        this.setExport('restoreFiles', () => {});
        this.setExport('encodeCheckpoint', () => new Uint8Array(8));
        this.setExport('decodeCheckpoint', () => new Map());
      },
      {context},
    );
  });
  await mod.evaluate();

  const canvas = {
    id: '', width: 0, height: 0, tabIndex: 0,
    style: {}, setAttribute() {}, focus() {}, remove() {},
    toBlob(cb) {cb(new Blob([new Uint8Array([1])]));},
  };
  const target = {
    append() {},
    ownerDocument: {defaultView: {}, createElement: () => canvas},
  };
  let headerDone = false;
  const reader = {
    abi: contentAbi,
    sizeBytes: 4096,
    async readInto(offset, out, signal) {
      if (!headerDone) {
        headerDone = true;
        out.fill(0);
        return out.byteLength;
      }
      if (readIntoImpl) return readIntoImpl(offset, out, signal);
      out.fill(0x11);
      return out.byteLength;
    },
  };
  const options = {
    target,
    assets: {'Play.js': 'blob:https://core.test/Play.js', 'Play.wasm': 'blob:https://core.test/Play.wasm'},
    disc: {sha256: 'e'.repeat(64), sizeBytes: 4096},
    content: {abi: contentAbi, contractSha256, disc: reader},
    onFailure: err => failures.push(err),
  };

  return {
    createRetromPlay: mod.namespace.createRetromPlay,
    options,
    requests,
    failures,
    events,
    fakeWorker,
    getWorkerErrorThrown: () => workerErrorThrown,
    getModule: () => nativeModule,
    getTerminated: () => terminated,
    triggerAbort: () => onAbortCb?.(),
  };
}

test('Play discDevice allows Slow 3G reads >15s without false CONTENT_IO_TIMEOUT and reports IO lifecycle', async () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realPerfNow = performance.now.bind(performance);
  const clock = createClock();
  globalThis.setTimeout = clock.setTimeout;
  globalThis.clearTimeout = clock.clearTimeout;
  performance.now = clock.now;
  try {
    const events = [];
    const failures = [];
    let releaseRead = null;
    const module = {HEAPU8: new Uint8Array(4096)};
    const reader = {
      sizeBytes: 4096,
      readInto(_offset, out, signal) {
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason ?? Error('CONTENT_IO_ABORTED')), {once: true});
          releaseRead = () => {out.fill(0x7a); resolve(out.length);};
        });
      },
    };
    const dev = discDevice(module, reader, err => failures.push(err), phase => events.push(phase));
    dev.read(0, 0, 64);
    assert.equal(dev.isIoActive(), true);
    await clock.advance(45000);
    assert.equal(dev.hasError(), false, 'Slow 3G read past 15s must not self-abort with CONTENT_IO_TIMEOUT');
    assert.equal(failures.length, 0);
    releaseRead();
    await clock.flushMicrotasks();
    assert.equal(dev.isDone(), true);
    assert.equal(dev.isIoActive(), false);
    assert.equal(module.HEAPU8[0], 0x7a);
    assert.deepEqual(events, ['start', 'end']);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    performance.now = realPerfNow;
  }
});

test('Play pause during active disc IO yields cleanly and resume drains pending pause without PLAY_OPERATION_BUSY', async () => {
  const clock = createClock();
  let finishRead = null;
  let pausePollReady = false;
  const h = await createPlayHarness({
    clock,
    pollImpl: req => {
      if (req?.op === 1) return pausePollReady ? 1 : 0;
      return 1;
    },
    readIntoImpl: (_offset, out) => new Promise(resolve => {
      finishRead = () => {out.fill(0x55); resolve(out.length);};
    }),
  });
  const handle = await h.createRetromPlay(h.options);
  const mod = h.getModule();
  mod.discImageDevice.read(0, 0, 64);
  assert.equal(mod.discImageDevice.isIoActive(), true);

  let pauseDone = false;
  const pausing = handle.pause().then(() => {pauseDone = true;});
  await clock.advance(250);
  await pausing;
  assert.equal(pauseDone, true, 'pause must yield within 250ms while disc IO is active');

  // When IO finishes and VM processes pause barrier, resume drains pending pause op cleanly before sending op=2.
  finishRead();
  await clock.flushMicrotasks();
  pausePollReady = true;
  const resuming = handle.resume();
  await clock.advance(20);
  await resuming;
  assert.deepEqual(h.requests.slice(-2).map(r => r.op), [1, 2]);
  await handle.stop();
});

test('Play stop silences and terminates pthreads before closing discImageDevice, and bounds hung AudioContext close', async () => {
  const clock = createClock();
  let activeSignal = null;
  const h = await createPlayHarness({
    clock,
    audioCloseHang: true,
    readIntoImpl: (_offset, _out, signal) => {
      activeSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          h.events.push('discReadAborted');
          reject(signal.reason ?? Error('CONTENT_IO_ABORTED'));
        }, {once: true});
      });
    },
  });
  const handle = await h.createRetromPlay(h.options);
  const mod = h.getModule();
  mod.discImageDevice.read(0, 0, 64);
  assert.ok(activeSignal);

  let stop1 = false;
  let stop2 = false;
  const p1 = handle.stop().then(() => {stop1 = true;});
  const p2 = handle.stop().then(() => {stop2 = true;});
  await clock.flushMicrotasks();
  assert.equal(activeSignal.aborted, true, 'stop must abort in-flight disc read immediately');
  assert.equal(h.getTerminated(), 1, 'stop must terminate pthreads cleanly');
  assert.deepEqual(
    h.events.slice(0, 2),
    ['terminateAllThreads', 'discReadAborted'],
    'pthreads must be terminated BEFORE discImageDevice.close() aborts active read',
  );
  assert.equal(mod.discImageDevice.hasError(), false, 'clean close must not mark hasError() for C++ to throw');

  // Even if a late worker ErrorEvent arrives during/after teardown, silenced onerror prevents throw.
  let prevented = false;
  h.fakeWorker.onerror({preventDefault() {prevented = true;}});
  assert.equal(prevented, true);
  assert.equal(h.getWorkerErrorThrown(), false);

  await clock.advance(250);
  await Promise.all([p1, p2]);
  assert.equal(stop1, true);
  assert.equal(stop2, true);
});

test('Play boot deadline slides during active Slow 3G disc IO and startup abort exits promptly', async () => {
  const clock = createClock();
  let bootDone = false;
  let finishRead = null;
  const h = await createPlayHarness({
    clock,
    pollImpl: req => (req?.op === 0 ? (bootDone ? 1 : 0) : 1),
    readIntoImpl: (_offset, out) => new Promise(resolve => {
      finishRead = () => {out.fill(0x21); resolve(out.length);};
    }),
  });
  const starting = h.createRetromPlay(h.options);
  for (let i = 0; i < 20 && !h.getModule()?.discImageDevice; i += 1) {
    await clock.flushMicrotasks();
    await new Promise(r => setImmediate(r));
  }
  h.getModule().discImageDevice.read(0, 0, 64);
  // Advance past the 30s request(0) timeout while disc IO is active: must not throw PLAY_CORE_TIMEOUT!
  await clock.advance(45000);
  finishRead();
  await clock.flushMicrotasks();
  bootDone = true;
  await clock.advance(30);
  const handle = await starting;
  await handle.stop();

  // Startup signal abort during active boot disc IO aborts reader and exits immediately.
  let abortSignal = null;
  const abortH = await createPlayHarness({
    clock,
    pollImpl: req => (req?.op === 0 ? 0 : 1),
    readIntoImpl: (_offset, _out, signal) => {
      abortSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason ?? Error('CONTENT_IO_ABORTED')), {once: true});
      });
    },
  });
  const controller = new AbortController();
  const abortStart = abortH.createRetromPlay({...abortH.options, signal: controller.signal});
  for (let i = 0; i < 20 && !abortH.getModule()?.discImageDevice; i += 1) {
    await clock.flushMicrotasks();
    await new Promise(r => setImmediate(r));
  }
  abortH.getModule().discImageDevice.read(0, 0, 64);
  assert.ok(abortSignal);
  controller.abort();
  await clock.advance(30);
  await assert.rejects(abortStart, /PLAY_RUNTIME_EXITED/);
  assert.equal(abortSignal.aborted, true);
  assert.equal(abortH.getTerminated(), 1);
});

test('Play crash latch terminates pthreads before isDone flips on disc IO abort and blocks unsafe C++ calls', async () => {
  const clock = createClock();
  let isDoneAtTerminate = null;
  const h = await createPlayHarness({
    clock,
    readIntoImpl: () => Promise.reject(Error('CONTENT_IO_ABORTED')),
  });
  const handle = await h.createRetromPlay(h.options);
  const mod = h.getModule();
  const origTerminate = mod.PThread.terminateAllThreads.bind(mod.PThread);
  mod.PThread.terminateAllThreads = () => {
    isDoneAtTerminate = mod.discImageDevice.isDone();
    origTerminate();
  };
  const requestsBefore = h.requests.length;

  mod.discImageDevice.read(0, 0, 64);
  await clock.flushMicrotasks();
  assert.equal(h.failures.length, 1);
  assert.equal(h.getTerminated(), 1, 'fatal disc IO abort must terminate pthreads immediately');
  assert.equal(isDoneAtTerminate, false, 'pthreads must terminate BEFORE isDone() wakes C++ to throw');
  assert.equal(handle.frameCount(), 0);

  // Late worker ErrorEvent after disc IO abort must stay silenced.
  let prevented = false;
  h.fakeWorker.onerror({preventDefault() {prevented = true;}});
  assert.equal(prevented, true);
  assert.equal(h.getWorkerErrorThrown(), false);

  // Subsequent pause/resume fail closed cleanly without issuing C++ retromRequest calls.
  await assert.rejects(() => handle.pause(), /CONTENT_IO_ABORTED/);
  await assert.rejects(() => handle.resume(), /CONTENT_IO_ABORTED/);
  assert.equal(h.requests.length, requestsBefore);

  await handle.stop();
  assert.equal(h.getTerminated(), 1);
});
