import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  ScrollView,
  Pressable,
  StyleSheet,
  useColorScheme,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Image,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { theme, palette } from './src/theme';
import { api, photoUrl, type Item, type ChatTurn } from './src/api';
import { searchCached } from './src/offline';
import { useSpeech } from './src/speech';
import { TabBar } from './src/components/TabBar';

/**
 * AI 查找 —— 对话框
 *
 * 为什么是「对话」而不是「搜索框」：
 * 找东西很少一次问清楚。"护照在哪" → "那户口本呢" → "还有没有别的证件"
 * 这种追问才是真实用法。一次性搜索每问一句都要重打上下文，
 * 而且答完就消失，想回头核对还得再问一遍。
 *
 * 事实全部来自 NAS 里的记录，模型只负责措辞。
 * 没有命中时明确说「没找到」，不乱猜——猜错的位置比没有答案更害人。
 */

interface Message {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  items?: Item[];
  suggestions?: Item[];
  /** AI 不可用、用了本地答案 */
  degraded?: boolean;
  /** 服务端命中的条数：0 = 确实没有 */
  matched?: number;
}

const GREETING: Message = {
  id: 'greeting',
  role: 'assistant',
  text: '想找什么？直接问就行，比如「我的护照放在哪」。\n连着问也可以：「那户口本呢」。',
};

const EXAMPLES = [
  '我的身份证放在哪了',
  '充电线都在哪',
  '最近放进柜子的有什么',
  '有几件东西是药品',
];

let seq = 0;
function nextId(): string {
  seq += 1;
  return `m${Date.now()}-${seq}`;
}

export default function ChatScreen() {
  const dark = useColorScheme() === 'dark';
  const p = palette(dark);
  const router = useRouter();
  const params = useLocalSearchParams<{ q?: string }>();
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);

  const [messages, setMessages] = useState<Message[]>([GREETING]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);

  /** 从首页搜索框带问题上来时，进门就直接问，不用再点一次发送 */
  const autoAsked = useRef(false);

  /**
   * 请求代号：每次「新对话」都 +1，让在途的旧请求结果作废。
   *
   * 之前点「新对话」只清空 messages，但正在转圈的 api.chat 没取消，
   * 它回来时用函数式 setMessages(ms => [...ms, 旧答案]) 又把答案塞回刚清空的对话。
   */
  const genRef = useRef(0);
  /**
   * 同步发送锁：busy 是 state，同一渲染批次里连续两次 send（键盘连按回车、
   * 连续两个语音 final 事件）时，两个闭包都看到 busy=false 而重复发出请求。
   * ref 是同步的，第一次 send 立刻上锁，第二次当场被挡。
   *
   * 存的是本次请求的 token，而不是简单 boolean：点「新对话」时旧请求还在路上，
   * 如果只是把锁置回 false，旧请求结束时又会无条件把新请求的锁清掉。
   */
  const inFlightRef = useRef<string | null>(null);

  /** 语音：问句也能说，不用打字 */
  const speech = useSpeech({
    lang: 'zh-CN',
    onResult: (text) => {
      const t = text.trim();
      if (!t) return;
      setInput(t);
      send(t);
    },
  });

  const scrollToEnd = useCallback(() => {
    // 内容高度变化有延迟，下一帧再滚，否则滚不到真正的底部
    requestAnimationFrame(() => scrollRef.current?.scrollToEnd({ animated: true }));
  }, []);

  useEffect(() => {
    scrollToEnd();
  }, [messages, busy, scrollToEnd]);

  // 带参进来：自动发一次
  useEffect(() => {
    const seed = params.q?.trim();
    if (!seed || autoAsked.current) return;
    autoAsked.current = true;
    send(seed);
    // send 是每次 render 新建的闭包，故意不放进依赖，只在挂载时触发一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.q]);

  async function send(raw?: string) {
    const q = (raw ?? input).trim();
    if (!q || busy || inFlightRef.current !== null) return;
    const requestToken = `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    inFlightRef.current = requestToken;

    setInput('');
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

    const myGen = genRef.current;
    const userMsg: Message = { id: nextId(), role: 'user', text: q };
    const history: ChatTurn[] = messages
      // 降级/兜底回复（「AI 连不上，先按名字找了 N 件」）不是模型说的话，
      // 喂回 history 会误导模型、污染上下文；只保留真实问答。
      .filter((m) => m.id !== 'greeting' && !m.degraded)
      .map((m) => ({ role: m.role, content: m.text }));

    setMessages((ms) => [...ms, userMsg]);
    setBusy(true);

    try {
      const r = await api.chat(q, history);
      // 期间点过「新对话」：这次结果属于上一个对话，丢弃
      if (myGen !== genRef.current) return;
      setMessages((ms) => [
        ...ms,
        {
          id: nextId(),
          role: 'assistant',
          text: r.answer,
          items: r.items,
          suggestions: r.suggestions,
          degraded: r.degraded,
          matched: r.matched,
        },
      ]);
    } catch (e) {
      /*
        接口整体失败（断网、服务器 5xx）。
        不能只说"出错了"——先退回本地按名字搜一遍，
        至少让用户看到库里有没有这件东西。
      */
      let fallbackText = e instanceof Error ? e.message : '没能连上服务器';
      let fallbackItems: Item[] = [];
      let localItems: Item[] = [];
      try {
        localItems = (await api.items({ q, limit: 20 })).items;
      } catch {
        // 在线接口也断了（真正离线）：用本地缓存再兜一层
        localItems = await searchCached(q, 20);
      }
      fallbackItems = localItems;
      fallbackText = localItems.length
        ? `AI 现在连不上，先按名字帮你找了 ${localItems.length} 件：`
        : 'AI 现在连不上，按名字也没找到。等会儿再试，或者换个叫法。';

      // 降级搜索期间也可能点了「新对话」，同样丢弃旧结果
      if (myGen !== genRef.current) return;
      setMessages((ms) => [
        ...ms,
        {
          id: nextId(),
          role: 'assistant',
          text: fallbackText,
          items: fallbackItems,
          degraded: true,
        },
      ]);
    } finally {
      // 发送锁只由持有它的这次请求释放。点过「新对话」后旧请求回来时，
      // 锁可能已经归新请求所有，不能被旧请求顺手清掉。
      if (inFlightRef.current === requestToken) inFlightRef.current = null;
      // 只让「当前这一代」请求解除忙碌；旧请求回来不能把新对话的 busy 关掉
      if (myGen === genRef.current) setBusy(false);
    }
  }

  function resetChat() {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    genRef.current += 1; // 作废在途请求
    // 新对话必须能立刻发问，不能被上一个对话的在途请求锁住。
    // 旧请求的 finally 会因为 token 不匹配而跳过释放，不会误清新请求的锁。
    inFlightRef.current = null;
    setMessages([GREETING]);
    setInput('');
    setBusy(false);
  }

  const isEmpty = messages.length <= 1;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: p.bg }} edges={['top']}>
      {/* 顶栏 */}
      <View style={styles.topBar}>
        <Pressable onPress={() => router.back()} hitSlop={12} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
          <Text style={{ fontSize: 22, color: p.text }}>‹</Text>
        </Pressable>
        <View style={{ flex: 1, marginLeft: 6 }}>
          <Text style={{ fontSize: 17, fontWeight: '600', color: p.text }}>AI 查找</Text>
          <Text style={{ fontSize: 11, color: p.textMuted, marginTop: 1 }}>
            答案来自你自己 NAS 里的记录
          </Text>
        </View>
        {!isEmpty ? (
          <Pressable onPress={resetChat} hitSlop={10} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
            <Text style={{ fontSize: 13, color: p.textMuted }}>新对话</Text>
          </Pressable>
        ) : null}
      </View>
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 0 : 0}
      >
        <ScrollView
          ref={scrollRef}
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 16, gap: 14 }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
        >
          {messages.map((m) => (
            <Bubble
              key={m.id}
              msg={m}
              dark={dark}
              onOpenItem={(id) => router.push(`/item/${id}`)}
            />
          ))}

          {/* 空对话时给示例问题，比让人面对一个空输入框好 */}
          {isEmpty ? (
            <View style={{ marginTop: 6, gap: 8 }}>
              <Text style={{ fontSize: 12, color: p.textMuted, paddingHorizontal: 4 }}>可以这样问</Text>
              {EXAMPLES.map((ex) => (
                <Pressable
                  key={ex}
                  onPress={() => send(ex)}
                  style={({ pressed }) => [
                    styles.example,
                    { borderColor: p.border, backgroundColor: p.card, opacity: pressed ? 0.65 : 1 },
                  ]}
                >
                  <Text style={{ fontSize: 14, color: p.text }}>{ex}</Text>
                  <Text style={{ fontSize: 15, color: p.textFaint }}>›</Text>
                </Pressable>
              ))}
            </View>
          ) : null}

          {/* 思考中 */}
          {busy ? (
            <View style={styles.aiRow}>
              <View style={[styles.avatar, { backgroundColor: p.primarySoft }]}>
                <Text style={{ fontSize: 13 }}>🔎</Text>
              </View>
              <View style={[styles.aiBubble, { backgroundColor: p.card, borderColor: p.border }]}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <ActivityIndicator size="small" color={p.primary} />
                  <Text style={{ fontSize: 13, color: p.textMuted }}>在记录里翻…</Text>
                </View>
              </View>
            </View>
          ) : null}
        </ScrollView>

        {/* 语音状态 */}
        {speech.listening ? (
          <View style={[styles.voiceBar, { backgroundColor: p.primarySoft }]}>
            <View style={styles.pulseDot} />
            <Text style={{ flex: 1, fontSize: 13, color: p.primary }} numberOfLines={2}>
              {speech.partial || '在听…说完自动发出去'}
            </Text>
            <Pressable onPress={speech.stop} hitSlop={8}>
              <Text style={{ fontSize: 12, color: p.primary, fontWeight: '600' }}>停</Text>
            </Pressable>
          </View>
        ) : null}

        {/* 输入条 */}
        <View style={[styles.inputBar, { backgroundColor: p.card, borderTopColor: p.border }]}>
          {speech.available ? (
            <Pressable
              onPress={() => {
                if (speech.listening) speech.stop();
                else speech.start();
              }}
              style={({ pressed }) => [
                styles.micBtn,
                {
                  backgroundColor: speech.listening ? p.danger : dark ? '#2A251D' : '#F2EDE6',
                  opacity: pressed ? 0.7 : 1,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel={speech.listening ? '停止语音' : '语音提问'}
            >
              <Text style={{ fontSize: 16 }}>{speech.listening ? '⏹' : '🎤'}</Text>
            </Pressable>
          ) : null}

          <TextInput
            value={input}
            onChangeText={setInput}
            placeholder="问一句，比如「护照在哪」"
            placeholderTextColor={p.textMuted}
            style={[
              styles.input,
              { color: p.text, backgroundColor: dark ? '#241F19' : '#F7F3ED' },
            ]}
            returnKeyType="send"
            onSubmitEditing={() => send()}
            multiline
            maxLength={500}
            accessibilityLabel="输入问题"
          />

          <Pressable
            onPress={() => send()}
            disabled={!input.trim() || busy}
            style={({ pressed }) => [
              styles.sendBtn,
              {
                backgroundColor: input.trim() && !busy ? p.primary : dark ? '#3A342A' : '#E7E2DB',
                transform: [{ scale: pressed ? 0.94 : 1 }],
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel="发送"
          >
            <Text
              style={{
                fontSize: 15,
                fontWeight: '700',
                color: input.trim() && !busy ? '#FFF' : p.textFaint,
              }}
            >
              ↑
            </Text>
          </Pressable>
        </View>
      </KeyboardAvoidingView>

      <TabBar active="chat" dark={dark} />
    </SafeAreaView>
  );
}

/* ────────────────────── 气泡 ────────────────────── */

function Bubble({
  msg,
  dark,
  onOpenItem,
}: {
  msg: Message;
  dark: boolean;
  onOpenItem: (id: string) => void;
}) {
  const p = palette(dark);

  if (msg.role === 'user') {
    return (
      <View style={{ alignItems: 'flex-end' }}>
        <View style={[styles.userBubble, { backgroundColor: p.primary }]}>
          <Text style={{ fontSize: 15, lineHeight: 22, color: '#FFF' }}>{msg.text}</Text>
        </View>
      </View>
    );
  }

  const items = msg.items ?? [];
  const suggestions = msg.suggestions ?? [];

  return (
    <View style={styles.aiRow}>
      <View style={[styles.avatar, { backgroundColor: p.primarySoft }]}>
        <Text style={{ fontSize: 13 }}>🔎</Text>
      </View>

      <View style={{ flex: 1, gap: 8 }}>
        <View style={[styles.aiBubble, { backgroundColor: p.card, borderColor: p.border }]}>
          <Text style={{ fontSize: 15, lineHeight: 23, color: p.text }}>{msg.text}</Text>

          {msg.degraded ? (
            <Text style={{ fontSize: 10, color: p.textFaint, marginTop: 8 }}>
              {items.length === 0
                ? 'AI 暂时不可用，按关键词也没找到记录'
                : 'AI 暂时不可用，这是直接查记录得到的结果'}
            </Text>
          ) : null}
        </View>

        {/* 命中的记录：点进去看大图和完整信息 */}
        {items.length > 0 ? (
          <View style={{ gap: 8 }}>
            {items.map((it) => (
              <ChatItemRow key={it.id} item={it} dark={dark} onPress={() => onOpenItem(it.id)} />
            ))}
          </View>
        ) : null}

        {/* 完全没命中时给几张照片让人眼认，比一句「没找到」有用 */}
        {items.length === 0 && suggestions.length > 0 ? (
          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 11, color: p.textMuted, marginLeft: 2 }}>这几个像吗</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
              {suggestions.map((it) => (
                <Pressable
                  key={it.id}
                  onPress={() => onOpenItem(it.id)}
                  style={({ pressed }) => [
                    { width: 96, opacity: pressed ? 0.8 : 1 },
                  ]}
                >
                  <SuggestionThumb item={it} dark={dark} />
                </Pressable>
              ))}
            </ScrollView>
          </View>
        ) : null}
      </View>
    </View>
  );
}

/** 命中记录：一张小卡，左边图右边「名字 + 在哪」 */
function ChatItemRow({ item, dark, onPress }: { item: Item; dark: boolean; onPress: () => void }) {
  const p = palette(dark);
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    photoUrl(item.photo).then((u) => alive && setUrl(u));
    return () => {
      alive = false;
    };
  }, [item.photo]);

  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.itemRow,
        { backgroundColor: p.card, borderColor: p.border, opacity: pressed ? 0.7 : 1 },
      ]}
      accessibilityRole="button"
      accessibilityLabel={`${item.name}，在${item.path}`}
    >
      <View style={[styles.itemThumb, { backgroundColor: dark ? '#2A251D' : '#EDE9E4' }]}>
        {url ? (
          <Image source={{ uri: url }} style={StyleSheet.absoluteFill} resizeMode="cover" />
        ) : (
          <Text style={{ fontSize: 16, opacity: 0.3 }}>📦</Text>
        )}
      </View>

      <View style={{ flex: 1 }}>
        <Text style={{ fontSize: 14, fontWeight: '600', color: p.text }} numberOfLines={1}>
          {item.name}
        </Text>
        <Text style={{ fontSize: 12, color: p.textMuted, marginTop: 2 }} numberOfLines={2}>
          {item.path || '还没记位置'}
        </Text>
        {item.note ? (
          <Text style={{ fontSize: 11, color: p.textFaint, marginTop: 3 }} numberOfLines={2}>
            {item.note}
          </Text>
        ) : null}
        <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
          {item.is_lent ? (
            <Text style={{ fontSize: 10, color: theme.color.warning }}>借给{item.lent_to}</Text>
          ) : null}
          {item.creator_name ? (
            <Text style={{ fontSize: 10, color: p.textFaint }}>{item.creator_name}记的</Text>
          ) : null}
        </View>
      </View>

      <Text style={{ fontSize: 16, color: p.textFaint }}>›</Text>
    </Pressable>
  );
}

function SuggestionThumb({ item, dark }: { item: Item; dark: boolean }) {
  const p = palette(dark);
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    photoUrl(item.photo).then((u) => alive && setUrl(u));
    return () => {
      alive = false;
    };
  }, [item.photo]);

  return (
    <View>
      <View style={[styles.thumb, { backgroundColor: dark ? '#2A251D' : '#EDE9E4' }]}>
        {url ? (
          <Image source={{ uri: url }} style={StyleSheet.absoluteFill} resizeMode="cover" />
        ) : (
          <Text style={{ fontSize: 20, opacity: 0.3 }}>📦</Text>
        )}
      </View>
      <Text style={{ fontSize: 11, color: p.text, marginTop: 4 }} numberOfLines={1}>
        {item.name}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 8,
    gap: 4,
  },
  userBubble: {
    maxWidth: '82%',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: theme.radius.lg,
    borderBottomRightRadius: 6,
  },
  aiRow: {
    flexDirection: 'row',
    gap: 8,
    alignItems: 'flex-start',
  },
  avatar: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  aiBubble: {
    flex: 1,
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderRadius: theme.radius.lg,
    borderBottomLeftRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  itemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 10,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  itemThumb: {
    width: 52,
    height: 52,
    borderRadius: theme.radius.sm,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  thumb: {
    width: 96,
    height: 96,
    borderRadius: theme.radius.sm,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  example: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 13,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  inputBar: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: Platform.OS === 'ios' ? 22 : 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  micBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  input: {
    flex: 1,
    minHeight: 40,
    maxHeight: 110,
    borderRadius: theme.radius.md,
    paddingHorizontal: 13,
    paddingTop: 10,
    paddingBottom: 10,
    fontSize: 15,
  },
  sendBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  voiceBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 12,
    marginBottom: 6,
    paddingHorizontal: 13,
    paddingVertical: 10,
    borderRadius: theme.radius.md,
  },
  pulseDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#DC2626',
  },
});
