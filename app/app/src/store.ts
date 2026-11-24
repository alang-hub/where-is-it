import { create } from 'zustand';
import { api, getToken, clearToken, type Item, type PlaceNode } from './api';

interface AuthState {
  token: string | null;
  user: { id: number; name: string; role: string } | null;
  ready: boolean;
  aiEnabled: boolean;          // 用户可在设置里全局关掉 AI
  init: () => Promise<void>;
  login: (name: string, pin: string) => Promise<void>;
  register: (name: string, pin: string, code?: string) => Promise<{ isFirst: boolean }>;
  logout: () => Promise<void>;
  setAiEnabled: (v: boolean) => void;
}

export const useAuth = create<AuthState>((set) => ({
  token: null,
  user: null,
  ready: false,
  aiEnabled: true,

  init: async () => {
    const token = await getToken();
    if (!token) {
      set({ token: null, user: null, ready: true });
      return;
    }
    try {
      const r = await api.me();
      set({ token, user: r.user, ready: true });
    } catch {
      // token 失效或连不上：清掉，让用户重新登录
      await clearToken();
      set({ token: null, user: null, ready: true });
    }
  },

  login: async (name, pin) => {
    const r = await api.login(name, pin);
    const { setToken } = await import('./api');
    await setToken(r.token);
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
    set({ token: r.token, user: r.user });
    return { isFirst: r.is_first };
  },

  logout: async () => {
    await api.logout().catch(() => {});
    await clearToken();
    set({ token: null, user: null });
  },

  setAiEnabled: (v) => set({ aiEnabled: v }),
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

export const usePlaces = create<PlaceState>((set) => ({
  tree: [],
  flat: [],
  loading: false,
  lastError: null,

  refresh: async () => {
    set({ loading: true, lastError: null });
    try {
      const [t, f] = await Promise.all([api.placeTree(), api.flatPlaces()]);
      set({ tree: t.tree, flat: f.places, loading: false });
    } catch (e) {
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

  reset: () => set({
    drafts: [],
    photo: null,
    recognizing: false,
    aiUnavailableReason: null,
    // 警告要在 reset 之后留给 UI 读取，所以这里不清；下一次 submit 开头清
  }),

  submit: async () => {
    // 每次提交先清掉上一次的警告，避免上次离线丢照片的提示一直挂着
    set({ lastSubmitWarning: null });
    const { drafts, placeId, photo } = get();
    if (!placeId) throw new Error('请选择存放位置');
    const valid = drafts.filter((d) => d.name.trim());
    if (valid.length === 0) throw new Error('至少填一件东西的名称');

    const payload = valid.map((d) => {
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
      };
    });

    // 离线时逐件入队（照片无法离线上传，提示用户）
    try {
      const r = await api.createItems({ items: payload, place_id: placeId, photo: photo ?? undefined });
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
      const { enqueueOp } = await import('./offline');
      for (const p of payload) {
        await enqueueOp('create_item', {
          name: p.name,
          category: p.category,
          note: p.note,
          place_id: placeId,
          name_source: p.name_source,
          category_source: p.category_source,
          ai_confidence: p.ai_confidence,
          ai_raw: p.ai_raw,
        });
      }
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
