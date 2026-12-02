const VIEW_ONCE_KEYS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'];
const MESSAGE_CONTAINER_KEYS = ['ephemeralMessage', 'deviceSentMessage', 'documentWithCaptionMessage'];

export function isViewOnceMessageType(messageType: string | null): boolean {
  return messageType !== null && VIEW_ONCE_KEYS.includes(messageType);
}

export function unwrapViewOnce(value: unknown): { message: unknown; viewOnce: boolean } {
  let current: unknown = value;
  let viewOnce = false;
  const maxDepth = VIEW_ONCE_KEYS.length + MESSAGE_CONTAINER_KEYS.length;

  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (!isRecord(current)) break;
    const record = current;

    const viewOnceKey = VIEW_ONCE_KEYS.find((key) => key in record);
    if (viewOnceKey) {
      viewOnce = true;
      const wrapper = record[viewOnceKey];
      if (isRecord(wrapper) && isRecord(wrapper.message)) {
        current = wrapper.message;
        continue;
      }
      break;
    }

    const wrapper = MESSAGE_CONTAINER_KEYS
      .map((key) => record[key])
      .find((candidate) => isRecord(candidate) && isRecord(candidate.message));
    if (!isRecord(wrapper)) break;
    current = wrapper.message;
  }

  return { message: current, viewOnce };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
