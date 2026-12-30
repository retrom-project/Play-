import {contentAbi, contractSha256, discDevice} from './disc-device.mjs';
import {MAX_CHECKPOINT_BYTES, captureFiles, restoreFiles, encodeCheckpoint, decodeCheckpoint} from './checkpoint.mjs';
import {bindInput} from './input.mjs';

export const RETROM_PLAY_ABI = 'play-host-v3';
export {contentAbi, contractSha256};
export const RETROM_PLAY_CHECKPOINT_MAX_BYTES = MAX_CHECKPOINT_BYTES;

const OPERATION_TIMEOUT_MS = 30000;
const BOOT_FIRST_FRAME_TIMEOUT_MS = 60000;
const PAUSE_ACTIVE_IO_YIELD_MS = 250;
const AUDIO_CLOSE_TIMEOUT_MS = 250;

export async function createRetromPlay(options) {
  if (options.content?.abi !== contentAbi || options.content.contractSha256 !== contractSha256 ||
      options.content.disc?.abi !== contentAbi || options.content.disc.sizeBytes !== options.disc.sizeBytes ||
      Object.keys(options.disc).sort().join(',') !== 'sha256,sizeBytes' || !/^[a-f0-9]{64}$/.test(options.disc.sha256)) {
    throw Error('CONTENT_IO_ABI_MISMATCH');
  }
  const win = options.target.ownerDocument.defaultView;
  const canvas = options.target.ownerDocument.createElement('canvas');
  canvas.id = 'outputCanvas'; canvas.setAttribute('aria-label', 'Play! PS2 game'); canvas.width = 640; canvas.height = 480; canvas.tabIndex = 0;
  canvas.style.cssText = 'display:block;width:100%;height:100%;object-fit:contain;';
  options.target.append(canvas);
  let stopped = false;
  let stopPromise = null;
  let failure = null;
  let module;
  let input;
  let ioActive = false;
  let ioEpoch = 0;
  let ioAborted = false;
  let crashed = false;
  let pendingPauseOp = false;
  let paused = false;
  let pthreadsTerminated = false;
  const reader = options.content.disc;
  const ioState = {
    active: () => ioActive || Boolean(module?.discImageDevice?.isIoActive?.()),
    epoch: () => ioEpoch,
  };
  function silenceWorker(worker) {
    if (!worker) {return;}
    try {worker.onerror = event => {event?.preventDefault?.();};} catch {}
    try {worker.onmessage = null;} catch {}
  }
  function terminatePthreads() {
    const pt = module?.PThread;
    if (!pt) {return;}
    for (const worker of pt.runningWorkers ?? []) {silenceWorker(worker);}
    for (const worker of pt.unusedWorkers ?? []) {silenceWorker(worker);}
    for (const worker of Object.values(pt.pthreads ?? {})) {silenceWorker(worker);}
    if (pthreadsTerminated) {return;}
    pthreadsTerminated = true;
    try {pt.terminateAllThreads?.();} catch {}
  }
  const onContentIo = phase => {
    if (phase === 'start') {
      ioActive = true;
      ioEpoch += 1;
    } else if (phase === 'error') {
      ioAborted = true;
      crashed = true;
      // Silence and terminate pthreads before disc-device.mjs sets isDone()=true,
      // preventing a doomed C++ polling thread from waking up and throwing uncaught.
      terminatePthreads();
    } else {
      ioActive = false;
      ioEpoch += 1;
    }
  };
  const reportFailure = error => {
    terminatePthreads();
    if (stopped || failure) {return;}
    failure = error instanceof Error ? error : Error('PLAY_RUNTIME_FAILED');
    options.onFailure?.(failure);
  };
  const onStartupAbort = () => {void stop();};
  function stop() {
    return stopPromise ??= stopInternal();
  }
  async function stopInternal() {
    if (stopped) {return;}
    stopped = true;
    options.signal?.removeEventListener('abort', onStartupAbort);
    input?.stop();
    // Silence and terminate pthreads FIRST before closing discImageDevice so no
    // doomed C++ polling thread wakes up to throw an uncaught worker exception.
    terminatePthreads();
    try {module?.discImageDevice?.close();} catch {}
    for (const context of Object.values(module?.AL?.contexts ?? {})) {
      if (context?.audioCtx?.close) {
        await Promise.race([
          context.audioCtx.close().catch(() => {}),
          new Promise(resolve => setTimeout(resolve, AUDIO_CLOSE_TIMEOUT_MS)),
        ]);
      }
    }
    canvas.remove();
  }
  const activeFailure = () => failure || (stopped && Error('PLAY_RUNTIME_EXITED'));
  function pollOperation() {
    try {
      return module.retromPoll();
    } catch (error) {
      crashed = true;
      throw error;
    }
  }
  async function drainPendingPause() {
    if (!pendingPauseOp) {return;}
    await waitFor(pollOperation, OPERATION_TIMEOUT_MS, activeFailure, ioState);
    pendingPauseOp = false;
  }
  async function request(operation, path = '') {
    if (stopped || failure) {throw failure ?? Error('PLAY_RUNTIME_EXITED');}
    if (crashed || ioAborted) {throw failure ?? Error('PLAY_CORE_ABORTED');}
    await drainPendingPause();
    try {
      module.retromRequest(operation, path);
    } catch (error) {
      crashed = true;
      throw error;
    }
    await waitFor(pollOperation, OPERATION_TIMEOUT_MS, activeFailure, ioState);
  }
  try {
    if (options.signal?.aborted) {throw Error('PLAY_RUNTIME_EXITED');}
    options.signal?.addEventListener('abort', onStartupAbort, {once: true});
    const {default: Play} = await import(assetURL(options.assets, 'Play.js'));
    module = await Play({canvas,
      locateFile: name => assetURL(options.assets, name),
      mainScriptUrlOrBlob: assetURL(options.assets, 'Play.js'),
      onAbort: () => {crashed = true; reportFailure(Error('PLAY_CORE_ABORTED'));},
    });
    if (stopped || options.signal?.aborted) {throw Error('PLAY_RUNTIME_EXITED');}
    module.discImageDevice = discDevice(module, reader, reportFailure, onContentIo);
    module.FS.mkdirTree('/retrom/mc0'); module.FS.mkdirTree('/retrom/mc1');
    module.ccall('initVm', '', [], []);
    module.retromConfigure();
    const restored = options.restorePayload ? decodeCheckpoint(options.restorePayload, options.disc.sha256) : null;
    if (restored) {restoreFiles(module.FS, restored);}
    const header = new Uint8Array(Math.min(8, options.disc.sizeBytes));
    await reader.readInto(0, header, options.signal);
    if (stopped || options.signal?.aborted) {throw Error('PLAY_RUNTIME_EXITED');}
    const extension = new TextDecoder().decode(header) === 'MComprHD' ? 'chd' : 'iso';
    await request(0, `game.${extension}`);
    if (restored) {await request(4);}
    await request(2);
    await waitFor(() => module.getFrames() > 0 ? 1 : 0, BOOT_FIRST_FRAME_TIMEOUT_MS, activeFailure, ioState);
    if (stopped || options.signal?.aborted) {throw Error('PLAY_RUNTIME_EXITED');}
    options.signal?.removeEventListener('abort', onStartupAbort);
    input = bindInput(module, canvas, win);
    canvas.focus();
  } catch (error) {await stop(); throw error;}
  return {
    canvas,
    frameCount: () => (stopped || crashed) ? 0 : module.getFrames(),
    async pause() {
      if (stopped || failure) {throw failure ?? Error('PLAY_RUNTIME_EXITED');}
      input?.pause();
      if (crashed || ioAborted || pendingPauseOp) {paused = true; return;}
      try {
        module.retromRequest(1, '');
      } catch (error) {
        crashed = true;
        throw error;
      }
      const completed = await waitForPause(pollOperation, OPERATION_TIMEOUT_MS, PAUSE_ACTIVE_IO_YIELD_MS, activeFailure, ioState);
      pendingPauseOp = !completed;
      paused = true;
    },
    async resume() {
      await request(2);
      paused = false;
      input.resume();
    },
    async checkpoint() {
      if (stopped || failure) {throw failure ?? Error('PLAY_RUNTIME_EXITED');}
      const wasPaused = paused;
      input.pause();
      if (pendingPauseOp) {
        await drainPendingPause();
      } else {
        await request(1);
      }
      try {
        await request(3);
        return encodeCheckpoint(captureFiles(module.FS), options.disc.sha256);
      } finally {
        try {module.FS.unlink('/retrom/state.zip');} catch { /* No completed state on failed save. */ }
        if (!wasPaused && !stopped && !failure && !crashed) {await request(2); input.resume();}
      }
    },
    screenshot: () => new Promise((resolve, reject) => canvas.toBlob(blob => blob?.size ? resolve(blob) : reject(Error('PLAY_SCREENSHOT_FAILED')), 'image/png')),
    stop,
  };
}

function assetURL(assets, name) {
  const url = assets?.[name];
  if (typeof url !== 'string' || !url.startsWith('blob:')) throw Error('PLAY_ASSET_INVALID');
  return url;
}

async function waitFor(poll, timeout, failure, ioState) {
  let until = performance.now() + timeout;
  let seenIoEpoch = ioState ? ioState.epoch() : 0;
  while (performance.now() < until) {
    const error = failure();
    if (error) {throw error;}
    const result = poll();
    if (result === 1) {return;}
    if (result < 0) {throw Error('PLAY_CORE_OPERATION_FAILED');}
    if (ioState) {
      const epoch = ioState.epoch();
      if (epoch !== seenIoEpoch || ioState.active()) {
        seenIoEpoch = epoch;
        until = performance.now() + timeout;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw Error('PLAY_CORE_TIMEOUT');
}

async function waitForPause(poll, timeout, activeIoYieldMs, failure, ioState) {
  let until = performance.now() + timeout;
  let seenIoEpoch = ioState.epoch();
  let activeIoYieldAt = ioState.active() ? performance.now() + activeIoYieldMs : null;
  while (performance.now() < until) {
    const error = failure();
    if (error) {throw error;}
    const result = poll();
    if (result === 1) {return true;}
    if (result < 0) {throw Error('PLAY_CORE_OPERATION_FAILED');}
    if (ioState.active()) {
      if (activeIoYieldAt === null) {
        activeIoYieldAt = performance.now() + activeIoYieldMs;
      }
      if (performance.now() >= activeIoYieldAt) {
        return false;
      }
    } else {
      activeIoYieldAt = null;
      const epoch = ioState.epoch();
      if (epoch !== seenIoEpoch) {
        seenIoEpoch = epoch;
        until = performance.now() + timeout;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw Error('PLAY_CORE_TIMEOUT');
}

if (typeof window !== 'undefined') {
  window.__RETROM_PLAY_CORE_MODULE_V1__ = {RETROM_PLAY_ABI, RETROM_PLAY_CHECKPOINT_MAX_BYTES, contentAbi, contractSha256, createRetromPlay};
}
