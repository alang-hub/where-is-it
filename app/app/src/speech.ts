/**
 * 语音输入
 *
 * 用系统自带的语音识别（iOS 的 Speech 框架 / Android 的 SpeechRecognizer），
 * 不上传音频到自己的服务器，也不需要额外的 API key。
 *
 * 关键设计：语音只是**另一种输入方式**，不是必需能力。
 * 权限被拒、设备不支持、识别失败，都必须安静降级到打字，
 * 不能把整个录入流程卡死。
 */
import { useEffect, useRef, useState, useCallback } from 'react';
import {
  ExpoSpeechRecognitionModule,
  useSpeechRecognitionEvent,
} from 'expo-speech-recognition';

const WEB = typeof window !== 'undefined' && typeof document !== 'undefined';

export interface SpeechState {
  /** 是否正在听 */
  listening: boolean;
  /** 已确认的文本（累加） */
  transcript: string;
  /** 当前这句话的临时结果 */
  partial: string;
  /** 错误信息，用于提示用户 */
  error: string | null;
  /** 设备/权限是否具备使用条件 */
  available: boolean;
  /** 正在请求权限 */
  requesting: boolean;
}

export interface UseSpeechOptions {
  lang?: string;
  /** 每识别出一段完整的话就回调（用于逐行填表） */
  onResult?: (text: string) => void;
  /** 只是往一个框里追加文字 */
  appendMode?: boolean;
}

/**
 * 语音识别 hook
 *
 * 用法：
 *   const speech = useSpeech({ lang: 'zh-CN', onResult: (t) => addRow(t) });
 *   speech.start(); speech.stop();
 */
export function useSpeech(opts: UseSpeechOptions = {}) {
  const { lang = 'zh-CN', onResult, appendMode = false } = opts;

  const [state, setState] = useState<SpeechState>({
    listening: false,
    transcript: '',
    partial: '',
    error: null,
    available: true,
    requesting: false,
  });

  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;

  // 权限请求是异步的：从点击到收到 start 事件之间 listening 还是 false，
  // 调用方按 listening 判断会连点触发多次 start()。用 ref 在这里挡住。
  const startingRef = useRef(false);

  // 最新一段临时识别结果。continuous=true 时用户说完最后一句立刻点停，
  // 这句往往还是 partial（没收到 final 事件）就被 end/stop 清掉了——
  // add-text 里最后一件物品、chat 里最后一个问题就此丢失。
  // 用 ref（而非 state）才能在 end/stop 的同步回调里拿到最新值。
  const partialRef = useRef('');
  const flushedRef = useRef(false);

  /** 把还没 final 的最后一句当作一次最终结果交出去，只交一次 */
  const flushPartial = useCallback(() => {
    if (flushedRef.current) return;
    flushedRef.current = true;
    const text = partialRef.current.trim();
    partialRef.current = '';
    if (text) onResultRef.current?.(text);
  }, []);

  // 检查设备是否支持（异步，不阻塞渲染）
  useEffect(() => {
    if (WEB) {
      // Web 上依赖浏览器 API，不如原生可靠，但能用
      const Supported =
        typeof window !== 'undefined' &&
        // @ts-expect-error 浏览器前缀
        (window.SpeechRecognition || window.webkitSpeechRecognition);
      setState((s) => ({ ...s, available: !!Supported }));
      return;
    }
    ExpoSpeechRecognitionModule.getSupportedLocales({})
      .then(() => setState((s) => ({ ...s, available: true })))
      .catch(() => setState((s) => ({ ...s, available: false })));
  }, []);

  /* ── 事件 ── */

  useSpeechRecognitionEvent('start', () => {
    flushedRef.current = false;
    setState((s) => ({ ...s, listening: true, error: null }));
  });

  useSpeechRecognitionEvent('end', () => {
    // 结束前把最后一句 partial 交出去，否则用户说完立刻停会丢最后一件
    flushPartial();
    setState((s) => ({ ...s, listening: false, partial: '' }));
  });

  useSpeechRecognitionEvent('result', (event) => {
    const text = event.results?.[0]?.transcript ?? '';
    if (!text) return;

    if (event.isFinal) {
      partialRef.current = '';
      setState((s) => ({
        ...s,
        transcript: appendMode ? `${s.transcript}${text}` : text,
        partial: '',
      }));
      // 每句完整的话立即回调，让调用方可以逐行加条目
      onResultRef.current?.(text);
    } else {
      partialRef.current = text;
      setState((s) => ({ ...s, partial: text }));
    }
  });

  useSpeechRecognitionEvent('error', (event) => {
    // 「no-speech」很常见（用户还没开口），不当成错误吓人
    const code = event.error ?? 'unknown';
    const friendly =
      code === 'no-speech'
        ? null
        : code === 'not-allowed' || code === 'service-not-allowed'
          ? '没有麦克风权限，去系统设置里打开'
          : code === 'network'
            ? '语音识别需要联网，检查一下网络'
            : '没听清，再试一次';

    setState((s) => ({ ...s, listening: false, partial: '', error: friendly }));
  });

  /* ── 控制 ── */

  const start = useCallback(async () => {
    // 防连点：权限请求期间 listening 尚未变 true，只靠调用方的
    // `if (listening) stop() else start()` 挡不住第二次点击。
    if (startingRef.current) return;
    startingRef.current = true;
    setState((s) => ({ ...s, error: null, requesting: true }));

    try {
      const perm = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
      if (!perm.granted) {
        setState((s) => ({
          ...s,
          requesting: false,
          available: false,
          error: '没有麦克风权限，去系统设置里打开',
        }));
        return;
      }

      setState((s) => ({ ...s, requesting: false }));
      ExpoSpeechRecognitionModule.start({
        lang,
        interimResults: true,
        // 连续识别：用户边说边停顿时不要立刻结束
        continuous: true,
        requiresOnDeviceRecognition: false,
        addsPunctuation: false,
      });
    } catch (e) {
      setState((s) => ({
        ...s,
        listening: false,
        requesting: false,
        error: e instanceof Error ? e.message : '语音启动失败',
      }));
    } finally {
      // 权限流程结束，允许下一次启动；真正的 listening 状态由 start/end 事件维护
      startingRef.current = false;
    }
  }, [lang]);

  const stop = useCallback(() => {
    // 同步 flush 最后一句：end 事件在某些平台/卸载时未必能回调到这里。
    // flushedRef 保证 end 之后再来/或 stop 触发 end 都不会重复提交。
    flushPartial();
    try {
      ExpoSpeechRecognitionModule.stop();
    } catch {
      /* 已经停了 */
    }
    setState((s) => ({ ...s, listening: false, partial: '' }));
  }, [flushPartial]);

  const reset = useCallback(() => {
    // available 由设备/权限探测决定，reset 只清一次听写的文本状态。
    // 之前无条件设回 true，权限被拒后调一次 reset 麦克风按钮又亮起来，
    // 用户点下去只会再撞一次「没有麦克风权限」。
    setState((s) => ({
      listening: false,
      transcript: '',
      partial: '',
      error: null,
      available: s.available,
      requesting: false,
    }));
  }, []);

  // 卸载时停掉识别：用户在听写中按返回键切页，语音还会在后台继续，
  // 结果回调打到已经卸载的页面（onResult 闭包里 fetch/导航都已失效）。
  useEffect(() => {
    return () => {
      if (!WEB) {
        try {
          ExpoSpeechRecognitionModule.stop();
        } catch {
          /* 已经停了 */
        }
      }
    };
  }, []);

  return { ...state, start, stop, reset };
}

// 文本处理逻辑拆到 speech-text.ts，方便单独测试
export { splitSpokenItems, guessCategory } from './speech-text';
