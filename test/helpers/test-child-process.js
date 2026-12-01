function exitStatus(child) {
  return child.exitCode !== null || child.signalCode !== null
    ? { code: child.exitCode, signal: child.signalCode }
    : null;
}

function describeExit({ code, signal }) {
  return `code=${code}, signal=${signal ?? 'none'}`;
}

function waitForChildEvent(child, label, timeoutMs, predicate) {
  return new Promise((resolve, reject) => {
    const finish = (error, value) => {
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('error', onError);
      child.off('message', onMessage);
      if (error) reject(error);
      else resolve(value);
    };
    const onExit = (code, signal) => {
      const status = { code, signal };
      if (!predicate) finish(null, status);
      else finish(new Error(`${label}: child exited (${describeExit(status)}) before sending the expected message`));
    };
    const onError = (cause) => finish(new Error(`${label}: ${cause.message}`, { cause }));
    const onMessage = (message) => {
      try {
        if (predicate(message)) finish(null, message);
      } catch (error) {
        finish(error);
      }
    };
    const timer = setTimeout(() => {
      const error = new Error(`${label}: timed out after ${timeoutMs} ms (pid=${child.pid ?? 'unavailable'})`);
      error.code = 'ERR_TEST_CHILD_TIMEOUT';
      finish(error);
    }, timeoutMs);
    const status = exitStatus(child);
    if (status) onExit(status.code, status.signal);
    else {
      child.on('exit', onExit);
      child.on('error', onError);
      if (predicate) child.on('message', onMessage);
    }
  });
}

export function waitForChildExit(child, label = 'child exit', timeoutMs = 10_000) {
  return waitForChildEvent(child, label, timeoutMs);
}

export function waitForChildMessage(child, predicate, label, timeoutMs = 10_000) {
  return waitForChildEvent(child, label, timeoutMs, predicate);
}

/** Subscribe before yielding after spawn. 'close' lets the last stdout bytes drain. */
export function waitForChildStdout(child, needle, label, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    let tail = '';
    const finish = (error) => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('close', onClose);
      child.off('error', onError);
      if (error) reject(error);
      else resolve();
    };
    const onData = (chunk) => {
      tail += String(chunk);
      if (tail.includes(needle)) finish();
      else tail = tail.slice(-Math.max(2000, needle.length));
    };
    const onClose = (code, signal) => finish(new Error(`${label}: child closed (${describeExit({ code, signal })}) before ${needle}\n${tail}`));
    const onError = (cause) => finish(new Error(`${label}: ${cause.message}`, { cause }));
    const timer = setTimeout(() => finish(new Error(`${label}: timed out after ${timeoutMs} ms waiting for ${needle}\n${tail}`)), timeoutMs);
    child.stdout.on('data', onData);
    child.once('close', onClose);
    child.once('error', onError);
  });
}

/** Terminate only the child this fixture spawned. A forced shutdown is still a failure. */
export async function stopChild(child, label = 'child cleanup', timeoutMs = 5_000) {
  if (!child) return;
  const status = exitStatus(child);
  if (status || child.pid === undefined) return status;
  const exited = waitForChildExit(child, label, timeoutMs);
  child.kill('SIGTERM');
  try {
    return await exited;
  } catch (error) {
    if (error.code !== 'ERR_TEST_CHILD_TIMEOUT') throw error;
    const forcedExit = waitForChildExit(child, `${label} after SIGKILL`, timeoutMs);
    child.kill('SIGKILL');
    await forcedExit;
    throw error;
  }
}
