import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { api, getToken, clearToken, type Item, type PlaceNode } from './api';

type AuthUser = { id: number; name: string; role: string };

const USER_KEY = 'auth.user';
const AI_KEY = 'auth.ai_enabled';

/** 把用户资料留在本机：断网冷启动时靠它显示「谁在用」，而不是把登录态清掉 */
async function cacheUser(user: AuthUser): Promise<void> {
  try {
    await AsyncStorage.setItem(USER_KEY, JSON.stringify(user));
  } catch {
    /* 缓存失败不影响当前会话 */
  }
}

async function readCachedUser(): Promise<AuthUser | null> {
  try {
    const raw = await AsyncStorage.getItem(USER_KEY);
    if (!raw) return null;
    const u = JSON.parse(raw) as AuthUser;
    return u && typeof u.id === 'number' ? u : null;
  } catch {
    return null;
  }
}

/**
 * 启动时只给 /auth/me 6 秒。
 *
 * 断网冷启动如果等满 15 秒的请求超时，用户会盯着启动图干等，
 * 而本地缓存明明已经够用了。超时后按「网络故障」处理，进离线模式；
 * 原来的请求即使后来成功/401 了，也有 unauthorizedHandler 兜底，不会漏掉。
 */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const e = new Error('连接超时') as Error & { status: number };
      e.status = 0;
      reject(e);
    }, ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

interface AuthState {
  token: string | null;
  user: AuthUser | null;
  ready: boolean;
  aiEnabled: boolean;          // 用户可在设置里全局关掉 AI
  init: () => Promise<void>;
  login: (name: string, pin: string) => Promise<void>;
  register: (name: string, pin: string, code?: string) => Promise<{ isFirst: boolean }>;
  logout: () => Promise<void>;
  setUser: (user: AuthUser) => void;
  setAiEnabled: (v: boolean) => void;
}

/**
 * 清空本地会话：token + 离线缓存 + 待同步队列 + 登录态的本地部分。
 *
 * 主动退出（logout）和被动登出（401 token 失效）都必须走这里，否则会串号：
 *   · A 账号 token 失效后 B 登录，A 的 op_queue 会被 _layout 的 sync() 推到 B 名下
 *   · A 的缓存物品/位置继续显示在 B 的界面上
 *
 * 单独抽成模块级函数，是因为 401 处理器不能调 logout()——后者会再发一次
 * api.logout()，用已失效的 token 请求会再次触发 401，形成递归。
 */
export async function clearLocalSession(): Promise<void> {
  await clearToken();
  // 图片 URL 缓存里可能有旧账号会话下拼出的地址，一起清掉
  try {
    const { clearPhotoUrlCache } = await import('./api');
    clearPhotoUrlCache();
  } catch {
    /* 忽略 */
  }
  // 缓存的用户资料也要清：否则 A 退出后登录页仍显示 A 的名字
  try {
    await AsyncStorage.removeItem(USER_KEY);
  } catch {
    /* 忽略 */
  }
  // 退出登录必须清空本地离线缓存和待同步队列（见 offline.ts wipeCache）。
  // 清缓存失败也不能挡住退出：token 已经清了，登录态一定要退出。
  try {
    const { wipeCache } = await import('./offline');
    await wipeCache();
  } catch {
    /* 清缓存失败不影响退出登录本身 */
  }
}

export const useAuth = create<AuthState>((set) => ({
  token: null,
  user: null,
  ready: false,
  aiEnabled: true,

  init: async () => {
    const [token, aiRaw] = await Promise.all([
      getToken(),
      AsyncStorage.getItem(AI_KEY).catch(() => null),
    ]);
    const aiEnabled = aiRaw !== '0';

    if (!token) {
      set({ token: null, user: null, ready: true, aiEnabled });
      return;
    }

    try {
      const r = await within(api.me(), 6000);
      await cacheUser(r.user);
      set({ token, user: r.user, ready: true, aiEnabled });
    } catch (e) {
      const status = (e as { status?: number })?.status;

      /**
       * 只有服务端明确说 token 无效（401）才清登录态。
       *
       * 之前这里不区分原因，任何错误都 clearToken：
       * 断网冷启动 → /auth/me 连不上 → 用户被踢回登录页，
       * 而登录页又需要网络，结果本地明明有完整缓存却什么都看不了。
       * 这和「断网时仍能浏览已同步数据」的设计目标正好相反。
       *
       * 网络故障时保留 token + 上次缓存的用户资料，进入离线模式；
       * 等联网后 401 处理器（或下一次请求）该踢再踢。
       */
      if (status === 401) {
        await clearLocalSession();
        set({ token: null, user: null, ready: true, aiEnabled });
      } else {
        const cached = await readCachedUser();
        set({ token, user: cached, ready: true, aiEnabled });
      }
    }
  },

  login: async (name, pin) => {
    const r = await api.login(name, pin);
    const { setToken } = await import('./api');
    await setToken(r.token);
    await cacheUser(r.user);
    set({ token: r.token, user: r.user });
  },

  /**
   * 注册。
   * 第一个账号自动成为管理员，之后的需要邀请码。
   * 注册成功直接登录，不让用户再填一遍。
   */
  register: async (name, pin, code) => {
    const r = await api.register(name, pin, code);
    const { setToken } = await import('./api');
    await setToken(r.token);
    await cacheUser(r.user);
    set({ token: r.token, user: r.user });
    return { isFirst: r.is_first };
  },

  logout: async () => {
    // 先通知服务端撤销 token（主动退出才有意义），再清本地会话。
    // 用 api.logout() 而不是裸 fetch，是为了复用它的超时/主备地址切换。
    await api.logout().catch(() => {});
    await clearLocalSession();
    set({ token: null, user: null });
  },

  setUser: (user) => {
    set({ user });
    void cacheUser(user);
  },

  setAiEnabled: (v) => {
    set({ aiEnabled: v });
    AsyncStorage.setItem(AI_KEY, v ? '1' : '0').catch(() => {});
  },
}));

/* ────────────── 位置树缓存 ────────────── */

interface PlaceState {
  tree: PlaceNode[];
  flat: {
    id: string;
    parent_id: string | null;
    name: string;
    kind: string;
    photo: string | null;
    path: string;
  }[];
  loading: boolean;
  lastError: string | null;
  refresh: () => Promise<void>;
}

/**
 * 位置刷新的请求代号。
 *
 * 首页、位置页、设置页、扫码页都会各自 refresh；先发的请求可能后回来。
 * 不加代号的话，旧响应会把新建/改名后的树覆盖回旧版本，用户看到
 * 「刚建的房间又没了」，直到下一次刷新才恢复。
 */
let placeRefreshGen = 0;

export const usePlaces = create<PlaceState>((set) => ({
  tree: [],
  flat: [],
  loading: false,
  lastError: null,

  refresh: async () => {
    const gen = ++placeRefreshGen;
    set({ loading: true, lastError: null });
    try {
      const [t, f] = await Promise.all([api.placeTree(), api.flatPlaces()]);
      if (gen !== placeRefreshGen) return;
      set({ tree: t.tree, flat: f.places, loading: false });
    } catch (e) {
      if (gen !== placeRefreshGen) return;
      set({
        loading: false,
        lastError: e instanceof Error ? e.message : '加载位置失败',
      });
    }
  },
}));

/* ────────────── 拍照入库草稿 ────────────── */

interface DraftState {
  drafts: import('./api').DraftItem[];
  placeId: string | null;
  recognizing: boolean;
  aiUnavailableReason: string | null;
  photo: { uri: string; name: string; type: string } | null;
  /**
   * 上次提交时的警告（目前只有一种：离线入队导致照片没存下来）。
   *
   * 不能只靠「返回空数组」让 UI 猜：空数组也可能只是服务端返回了 0 件。
   * 明确带一句话，界面才能诚实地告诉用户「文字存了，照片没存」。
   */
  lastSubmitWarning: string | null;
  /** 识别代号：skipAi/重新拍照时 +1，让在途的旧识别结果作废 */
  recognizeGen: number;

  startRecognition: (photo: { uri: string; name: string; type: string }, aiEnabled: boolean) => Promise<void>;
  setPlace: (id: string | null) => void;
  renameDraft: (idx: number, name: string) => void;
  recategorizeDraft: (idx: number, category: string) => void;
  /** 改详细说明：颜色、型号、放在哪一格 */
  annotateDraft: (idx: number, note: string) => void;
  removeDraft: (idx: number) => void;
  addManualDraft: () => void;
  skipAi: () => void;
  reset: () => void;
  submit: () => Promise<Item[]>;
}

export const useDraft = create<DraftState>((set, get) => ({
  drafts: [],
  placeId: null,
  recognizing: false,
  aiUnavailableReason: null,
  photo: null,
  lastSubmitWarning: null,
  recognizeGen: 0,

  /**
   * 拍照后立即进入「识别中」，同时给出空表单让用户能马上手填。
   * AI 结果回来后就地填充，不打断用户已经输入的内容。
   */
  startRecognition: async (photo, aiEnabled) => {
    // 每开一次识别就 +1，旧识别回来时靠它判断是否已被跳过/替换
    const gen = get().recognizeGen + 1;
    set({
      photo,
      drafts: [],
      recognizing: aiEnabled,
      aiUnavailableReason: aiEnabled ? null : '已在设置中关闭 AI 识别',
      recognizeGen: gen,
    });

    if (!aiEnabled) return;

    try {
      const r = await api.recognize(photo);
      // 期间点过「不等了」或重新拍了照：这次结果作废，别覆盖手填内容
      if (gen !== get().recognizeGen) return;
      const current = get().drafts;

      // 用户已经在手填了：只在不覆盖现有内容的前提下补进去
      if (r.available && r.items.length > 0) {
        const existingNames = new Set(current.map((d) => d.name.trim()));
        const added = r.items
          .filter((it) => !existingNames.has(it.name.trim()))
          .map((it) => ({
            name: it.name,
            category: it.category,
            // AI 不认识「放在哪一格」，说明一律留空由人来写。
            // 这里要是让模型猜，填出来的东西会比空着更误导。
            note: '',
            confidence: it.confidence,
            source: 'ai' as const,
            aiRaw: { name: it.name, category: it.category },
          }));
        set({ drafts: [...current, ...added], recognizing: false, aiUnavailableReason: null });
      } else {
        set({
          recognizing: false,
          aiUnavailableReason: r.reason ?? (r.items.length === 0 ? '没认出来，手动填一下吧' : null),
        });
      }
    } catch (e) {
      // 同样：跳过/重拍之后到达的旧错误也不该覆盖「已跳过」
      if (gen !== get().recognizeGen) return;
      set({
        recognizing: false,
        aiUnavailableReason: e instanceof Error ? e.message : 'AI 暂时不可用，手动填就行',
      });
    }
  },

  setPlace: (id) => set({ placeId: id }),

  renameDraft: (idx, name) =>
    set((s) => {
      const drafts = [...s.drafts];
      if (drafts[idx]) {
        drafts[idx] = {
          ...drafts[idx]!,
          name,
          // 只要用户改过，就算 ai_edited，且保留 aiRaw 供纠错学习
          source: drafts[idx]!.source === 'ai' ? 'ai' : 'manual',
        };
      }
      return { drafts };
    }),

  recategorizeDraft: (idx, category) =>
    set((s) => {
      const drafts = [...s.drafts];
      if (drafts[idx]) drafts[idx] = { ...drafts[idx]!, category };
      return { drafts };
    }),

  annotateDraft: (idx, note) =>
    set((s) => {
      const drafts = [...s.drafts];
      if (drafts[idx]) drafts[idx] = { ...drafts[idx]!, note };
      return { drafts };
    }),

  removeDraft: (idx) =>
    set((s) => ({ drafts: s.drafts.filter((_, i) => i !== idx) })),

  addManualDraft: () =>
    set((s) => ({
      drafts: [...s.drafts, { name: '', category: '其他', note: '', confidence: 1, source: 'manual' }],
    })),

  /** 用户不想等 AI：立刻清空识别态，并让在途识别结果作废 */
  skipAi: () => set((s) => ({
    recognizing: false,
    aiUnavailableReason: '已跳过 AI，手动填写',
    recognizeGen: s.recognizeGen + 1,
  })),

  reset: () => set((s) => ({
    drafts: [],
    photo: null,
    recognizing: false,
    aiUnavailableReason: null,
    /**
     * 关掉扫码页/提交完这批时，AI 识别可能还在路上。
     * 不加代号的话，它回来仍会往刚清空的草稿里塞几条 AI 结果：
     * 用户下次打开扫码页会看到上次那张照片留下的“幽灵草稿”，
     * 照片本身却已经被 reset 清掉了。
     */
    recognizeGen: s.recognizeGen + 1,
    // 警告要在 reset 之后留给 UI 读取，所以这里不清；下一次 submit 开头清
  })),

  submit: async () => {
    // 每次提交先清掉上一次的警告，避免上次离线丢照片的提示一直挂着
    set({ lastSubmitWarning: null });
    const { drafts, placeId, photo } = get();
    if (!placeId) throw new Error('请选择存放位置');
    const valid = drafts.filter((d) => d.name.trim());
    if (valid.length === 0) throw new Error('至少填一件东西的名称');

    // 一次提交只生成一个批次幂等键：
    // 在线请求超时后切备用地址、甚至转成离线队列，服务端都靠它认出这是同一批，
    // 不会把同一件东西建两遍。队列里每条再带上下标，回放时能认领在线批次里的成品。
    const requestId = `batch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

    const payload = valid.map((d, index) => {
      const isEdited =
        d.source === 'ai' && d.aiRaw && (d.aiRaw.name !== d.name.trim() || d.aiRaw.category !== d.category);
      const note = d.note.trim();
      return {
        name: d.name.trim(),
        category: d.category,
        // 详细说明必须一起提交。
        // 之前这里漏了 note，「东西叫什么」录进去了、
        // 「长什么样放哪个格子」却丢了，等于最有用的一句没存下来。
        note: note ? note : null,
        name_source: (isEdited ? 'ai_edited' : d.source === 'ai' ? 'ai' : 'manual') as
          | 'ai'
          | 'manual'
          | 'ai_edited',
        category_source: (isEdited ? 'ai_edited' : d.source === 'ai' ? 'ai' : 'manual') as
          | 'ai'
          | 'manual'
          | 'ai_edited',
        ai_confidence: d.source === 'ai' ? d.confidence : undefined,
        ai_raw: d.aiRaw ? JSON.stringify(d.aiRaw) : undefined,
        client_request_id: requestId,
        client_item_index: index,
      };
    });

    // 离线时逐件入队（照片无法离线上传，提示用户）
    try {
      const r = await api.createItems({
        items: payload,
        place_id: placeId,
        photo: photo ?? undefined,
        request_id: requestId,
      });
      get().reset();
      return r.items;
    } catch (e) {
      const { isNetworkError } = await import('./sync');
      if (!isNetworkError(e)) throw e;

      // 断网：把每一件排进队列，联网后自动补发
      //
      // 注意要搬全字段。之前这里只传了 name/category/place_id/name_source，
      // 于是离线录入的 AI 结果全部退化成 manual：
      //   - category_source 丢了 → AI 给的分类被当成人填的
      //   - ai_confidence 丢了   → AI 准确率统计失真
      //   - ai_raw 丢了          → 之后没法判断「AI 识别后又改过」
      //   - note 丢了            → 详细说明整条丢掉
      // 照片本来就传不了（队列是 JSON），这一点在 UI 上另有提示。
      const { enqueueOps } = await import('./offline');
      // 整批原子入队：中途任何一条失败都会整体回滚，避免"部分入队 + 用户重试"
      // 造成联网后重复建单。
      await enqueueOps(payload.map((p) => ({
        kind: 'create_item' as const,
        payload: {
          name: p.name,
          category: p.category,
          note: p.note,
          place_id: placeId,
          name_source: p.name_source,
          category_source: p.category_source,
          ai_confidence: p.ai_confidence,
          ai_raw: p.ai_raw,
          client_request_id: p.client_request_id,
          client_item_index: p.client_item_index,
        },
      })));
      const { useSync } = await import('./sync');
      await useSync.getState().refreshPending();

      get().reset();
      // 照片无法进 JSON 队列：不告诉用户就等于骗他「都存好了」。
      // 联网后文字会自动补发，但那张照片永远没了，得让他现在就知道。
      if (photo) {
        set({
          lastSubmitWarning:
            '东西已记下，联网后自动同步；但这次是离线录入，照片没能保存，联网后记得补拍一张。',
        });
      }
      // 返回给 UI 的信号：空数组表示没拿到服务端记录，但没有报错
      return [];
    }
  },
}));
