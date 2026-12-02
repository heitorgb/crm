export interface SharedPixKey {
  key: string;
  keyType: string | null;
  merchantName: string | null;
}

export const PIX_MESSAGE_CONTENT = 'Chave Pix';

export function readPixKey(message: unknown): SharedPixKey | null {
  if (!isRecord(message) || !isRecord(message.interactiveMessage)) return null;
  const flow = message.interactiveMessage.nativeFlowMessage;
  if (!isRecord(flow) || !Array.isArray(flow.buttons)) return null;

  for (const button of flow.buttons) {
    if (!isRecord(button) || button.name !== 'payment_info') continue;
    const params = parseParams(button.buttonParamsJson);
    if (!isRecord(params) || !Array.isArray(params.payment_settings)) continue;

    for (const setting of params.payment_settings) {
      if (!isRecord(setting) || setting.type !== 'pix_static_code') continue;
      const pix = setting.pix_static_code;
      if (!isRecord(pix)) continue;
      const key = readText(pix.key);
      if (key) {
        return {
          key,
          keyType: readText(pix.key_type)?.toUpperCase() ?? null,
          merchantName: readText(pix.merchant_name),
        };
      }
    }
  }

  return null;
}

function parseParams(value: unknown): unknown {
  if (typeof value !== 'string' || value.length > 16_384) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function readText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && text.length <= 254 && !/\p{Cc}/u.test(text) ? text : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
