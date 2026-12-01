async function gainRequest(action, data, keepalive = false) {
  const response = await fetch(`/gain/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    keepalive,
  });
  if (response.status === 404) throw new Error('Restart Timegrapher to enable system input gain.');
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

export function startSystemGain(input, update) {
  const token = crypto.randomUUID();
  let active = false;
  let closed = false;
  let sending = false;
  let peak = 0;
  let duration = 0;

  const release = () => gainRequest('stop', { token }, true).catch(() => {});
  const fail = error => {
    active = false;
    if (!closed) update({ state: 'error', message: error.message });
    release();
  };

  update({ state: 'connecting' });
  gainRequest('start', { token, ...input }).then(result => {
    if (closed) return release();
    active = true;
    update(result);
  }).catch(fail);

  return {
    sample(blockPeak, seconds, watchLike) {
      if (!active) return;
      peak = Math.max(peak, blockPeak);
      duration += seconds;
      if (duration < 0.95 || sending) return;
      const data = { token, peak: Math.min(peak, 2), watchLike };
      peak = 0;
      duration = 0;
      sending = true;
      gainRequest('sample', data).then(result => {
        if (!closed) update(result);
      }).catch(fail).finally(() => { sending = false; });
    },
    stop() {
      closed = true;
      active = false;
      release();
    },
  };
}
