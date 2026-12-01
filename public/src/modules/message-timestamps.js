// Viewer and persisted Session baselines use a parallel timestamp array.
export function attachMessagesTimestamps(messages, timestamps) {
  if (!Array.isArray(messages) || !Array.isArray(timestamps)
    || timestamps.length !== messages.length) return messages;
  return messages.map((message, index) => {
    const timestamp = timestamps[index];
    if (!Number.isFinite(timestamp) || message?._ts === timestamp) return message;
    return { ...message, _ts: timestamp };
  });
}
