import type {
  BackgroundMessageResponse,
  BackgroundMessageType,
  BackgroundRequestMessage,
} from '../types/messages';

/**
 * 前台（Popup / Options / Content Script）向 Background Service Worker 发送强类型消息
 */
export async function sendBackgroundMessage<K extends BackgroundMessageType>(
  message: BackgroundRequestMessage<K>,
): Promise<BackgroundMessageResponse<K>> {
  try {
    const response = (await chrome.runtime.sendMessage(
      message,
    )) as BackgroundMessageResponse<K> | undefined;

    if (
      response &&
      typeof response === 'object' &&
      'ok' in response &&
      typeof response.ok === 'boolean'
    ) {
      return response;
    }

    return {
      ok: false,
      error: '后台服务未返回有效响应，请重试',
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: detail || '无法连接到扩展后台服务',
    };
  }
}
