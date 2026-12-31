// LLM プロファイル設定 / エラー分類 / フォールバック文面の検証
// 実行: npx tsx tests/llm.test.ts
//
// 目的（2026-09-02 の定型文多発バグの再発防止）:
//   1. thinkingLevel に Gemini の有効値以外（"none" 等）が入らないこと。
//      "none" を送ると HTTP 400 になり、その経路の生成が100%失敗して
//      全通がフォールバック定型文に落ちる。しかも定型文は「それらしい文」
//      なので LINE 上は正常に見え、外から気づけなかった。
//   2. リトライが「条件を変えて」再試行すること（同一条件の再試行は無意味）。
//   3. 恒久的な失敗（400）は再試行対象外、一時障害（429/5xx）は対象。
//   4. フォールバック文面が emotion で変わること。
//      通知は (emotion, complaint) の変化で発火するので、complaint 据え置きで
//      emotion だけ変わる再通知のとき、旧実装は毎回まったく同じ文字列を送っていた。
import { CHARACTER_LABELS } from "../app/src/characters.js";
import {
  buildPrompt,
  CHARACTERS,
  describeLlmFailure,
  endsSentence,
  hasOwnerMessage,
  LLM_PROFILES,
  LLM_RETRY_CONFIG,
  LlmEmptyResponseError,
  LlmHttpError,
  LlmTruncatedError,
} from "../supabase/functions/_shared/llm.ts";
import {
  FALLBACK_REPLIES,
  fallbackMessage,
  fallbackReply,
} from "../supabase/functions/_shared/fallback.ts";
import {
  Complaint,
  Emotion,
} from "../supabase/functions/_shared/emotionTable.ts";

let pass = 0, fail = 0;
function assert(name: string, cond: boolean, detail = "") {
  if (cond) {
    pass++;
    console.log(`PASS ${name}`);
  } else {
    fail++;
    console.log(`FAIL ${name} ${detail}`);
  }
}

// Google AI Studio の gemini-3.6-flash で選べる思考レベル。ここに無い値は 400 になる。
const VALID_THINKING = ["minimal", "low", "medium", "high"];

console.log("--- LLMプロファイル ---");
for (const [name, cfg] of Object.entries(LLM_PROFILES)) {
  assert(
    `${name}: thinkingLevel が有効値`,
    VALID_THINKING.includes(cfg.thinkingLevel),
    `got "${cfg.thinkingLevel}"`,
  );
  assert(
    `${name}: 予算が60文字のセリフ＋思考に足りる`,
    cfg.maxOutputTokens >= 400,
    `got ${cfg.maxOutputTokens}`,
  );
}
assert(
  "retry: thinkingLevel が有効値",
  VALID_THINKING.includes(LLM_RETRY_CONFIG.thinkingLevel),
);
assert(
  "retry は interactive と条件が違う（予算が厚い）",
  LLM_RETRY_CONFIG.maxOutputTokens > LLM_PROFILES.interactive.maxOutputTokens,
  `retry=${LLM_RETRY_CONFIG.maxOutputTokens} interactive=${LLM_PROFILES.interactive.maxOutputTokens}`,
);
assert(
  "retry は batch とも条件が違う（予算が厚い）",
  LLM_RETRY_CONFIG.maxOutputTokens > LLM_PROFILES.batch.maxOutputTokens,
);

console.log("--- HTTPエラーの再試行可否 ---");
assert(
  "400（設定ミス）は再試行しない",
  new LlmHttpError(400, "bad request").retryable === false,
);
assert(
  "403（認証）は再試行しない",
  new LlmHttpError(403, "forbidden").retryable === false,
);
assert(
  "429（レート制限）は再試行する",
  new LlmHttpError(429, "rate limit").retryable === true,
);
assert(
  "500（サーバ側）は再試行する",
  new LlmHttpError(500, "internal").retryable === true,
);
assert(
  "503（過負荷）は再試行する",
  new LlmHttpError(503, "overloaded").retryable === true,
);

console.log("--- 失敗理由のラベル（conversation_logs.finish_reason 用） ---");
assert(
  "HTTPエラー → HTTP_400",
  describeLlmFailure(new LlmHttpError(400, "x")) === "HTTP_400",
);
assert(
  "打ち切り → MAX_TOKENS",
  describeLlmFailure(new LlmTruncatedError("途中まで", "MAX_TOKENS")) ===
    "MAX_TOKENS",
);
assert(
  "SAFETY もそのまま残る",
  describeLlmFailure(new LlmTruncatedError("", "SAFETY")) === "SAFETY",
);
assert(
  "空応答 → EMPTY",
  describeLlmFailure(new LlmEmptyResponseError("{}")) === "EMPTY",
);
assert(
  "想定外の例外でも落ちない",
  typeof describeLlmFailure(new Error("boom")) === "string",
);
assert("例外以外でも落ちない", describeLlmFailure("なにか") === "ERROR");

console.log("--- フォールバック文面 ---");
const COMPLAINTS: Complaint[] = [
  "水分不足",
  "水分過多",
  "日照不足",
  "日照過剰",
  "温度低すぎ",
  "温度高すぎ",
  "湿度低すぎ",
  "湿度高すぎ",
];
const ALL_EMOTIONS: Emotion[] = ["満足", "軽い不満", "不満", "不安", "苛立ち"];

assert(
  "満足（complaint=null）は専用の定型文",
  fallbackMessage(null) === fallbackMessage(null, "満足") &&
    fallbackMessage(null).length > 0,
);

for (const c of COMPLAINTS) {
  const mild = fallbackMessage(c, "不満");
  const strong = fallbackMessage(c, "苛立ち");
  assert(`${c}: 感情が強まると文面が変わる`, mild !== strong, `both="${mild}"`);
  assert(
    `${c}: どの感情でも空文字にならない`,
    ALL_EMOTIONS.every((e) => fallbackMessage(c, e).length > 0),
  );
  assert(`${c}: emotion 省略時も従来どおり返る`, fallbackMessage(c).length > 0);
  assert(
    `${c}: 60文字以内`,
    ALL_EMOTIONS.every((e) => fallbackMessage(c, e).length <= 60),
  );
}

// フォールバックはキャラ非依存。一人称を書くと tsundere / keigo で口調が破綻する。
const FIRST_PERSON = ["ボク", "わたし", "わたくし", "僕", "私"];
const allLines = COMPLAINTS.flatMap((c) =>
  ALL_EMOTIONS.map((e) => fallbackMessage(c, e))
)
  .concat(fallbackMessage(null));
assert(
  "全定型文が一人称を含まない（キャラ非依存）",
  allLines.every((l) => !FIRST_PERSON.some((p) => l.includes(p))),
  allLines.filter((l) => FIRST_PERSON.some((p) => l.includes(p))).join(" / "),
);

// 確認できていない被害を断定しない（llm.ts の complaintCaution と同じ制約）
const FORBIDDEN = ["カビ", "腐っ", "根腐れ", "葉焼け", "枯れ"];
assert(
  "全定型文が未確認の被害を断定しない",
  allLines.every((l) => !FORBIDDEN.some((w) => l.includes(w))),
  allLines.filter((l) => FORBIDDEN.some((w) => l.includes(w))).join(" / "),
);

// 主訴が違えば文面も違う（取り違えの検知）
const strongLines = COMPLAINTS.map((c) => fallbackMessage(c, "苛立ち"));
assert("主訴ごとに文面が一意", new Set(strongLines).size === COMPLAINTS.length);

console.log("--- プロンプト ---");
// 水やりの直後は、何で元気になったかを書く（お礼として伝えるため）
{
  const base = {
    plantName: "カラ美",
    plantProfile: "calathea",
    characterId: "amaenbo",
    state: {
      emotion: "満足" as Emotion,
      complaint: null,
      urgency: "none",
      duration_hours: 0,
      duration_label: "",
    } as Parameters<typeof buildPrompt>[0]["state"],
    recentConversation: [],
    relationshipSummary: null,
  };
  assert(
    "水やりの直後は、プロンプトに水をもらったと書く",
    buildPrompt({ ...base, justWatered: true }).includes("水をもらった"),
  );
  assert(
    "水やりがなければ書かない",
    !buildPrompt(base).includes("水をもらった"),
  );
  // 日が差しただけで「移動してくれてありがとう」と言っていた
  assert(
    "書かれていない飼い主の行動にお礼を言わせない",
    buildPrompt(base).includes("決めつけたりしてはいけません"),
  );
  // 「〜ボク最高に幸せなの」が何通も続いていた
  const plantSaid = (message: string, minutesAgo: number) => ({
    role: "plant" as const,
    message,
    created_at: new Date(Date.now() - minutesAgo * 60000).toISOString(),
  });
  const conversation = [1, 2, 3, 4, 5, 6].map((i) =>
    plantSaid(`発言${i}。`, i * 10)
  );
  const prompt = buildPrompt({ ...base, recentConversation: conversation });
  assert(
    "最近の自分の発言を5通まで見せ、同じ文末を避けさせる",
    prompt.includes("「発言1。」") && prompt.includes("「発言5。」") &&
      !prompt.includes("「発言6。」"),
  );
  const unwell = {
    ...base,
    state: {
      emotion: "不満" as Emotion,
      complaint: "水分不足",
      urgency: "medium",
      duration_hours: 2,
      duration_label: "2時間",
    } as Parameters<typeof buildPrompt>[0]["state"],
  };
  assert(
    "不調のときは「良くなった」と書かない",
    !buildPrompt(unwell).includes("良くなった"),
  );
  const danger = {
    ...unwell,
    state: { ...unwell.state, urgency: "high" as const },
  };
  assert(
    "危険なときだけ、急いでいると分かる言い方を指示する",
    buildPrompt(danger).includes("急いでいる") &&
      !buildPrompt(unwell).includes("急いでいる"),
  );
  assert(
    "不調でも、水をもらった直後なら書く",
    buildPrompt({ ...unwell, justWatered: true }).includes("水をもらった"),
  );
  assert(
    "文を句読点で終えさせる",
    prompt.includes("「。」「！」「？」のどれかで終えて"),
  );
  // 種類を伝えないと、サボテンでも「葉っぱが…」と話してしまう
  assert(
    "植物の種類を伝える",
    buildPrompt(base).includes("「カラ美」で、カラテアです") &&
      buildPrompt({ ...base, plantProfile: "cactus" }).includes("サボテンです"),
  );
  assert(
    "元気者と眠たがりは、それぞれの一人称で話させる",
    buildPrompt({ ...base, characterId: "genki" }).includes("「オレ」") &&
      buildPrompt({ ...base, characterId: "nemutagari" }).includes(
        "眠たがり",
      ),
  );
  assert(
    "知らない種類なら、種類は書かずに名前だけ伝える",
    buildPrompt({ ...base, plantProfile: "unknown" }).includes(
      "あなたの名前は「カラ美」です。",
    ),
  );
}

console.log("--- 言い回し ---");
{
  const prompt = buildPrompt({
    plantName: "サボ太郎",
    plantProfile: "cactus",
    characterId: "genki",
    state: {
      emotion: "不満" as Emotion,
      complaint: "湿度低すぎ",
      urgency: "low",
      duration_hours: 3,
      duration_label: "3時間",
    } as Parameters<typeof buildPrompt>[0]["state"],
    recentConversation: [],
    relationshipSummary: null,
  });
  // 例の文を渡すと「3時間前にも言ったけど」が何通も続いた
  assert("前にも頼んだという例を渡さない", !prompt.includes("前にも"));
  assert("サボテンの指示に葉の言葉を入れない", !prompt.includes("葉先"));
  assert(
    "サボテンの定型文に葉の言葉を入れない",
    (["不満", "苛立ち"] as Emotion[]).every((e) =>
      !fallbackMessage("湿度低すぎ", e, "cactus").includes("葉")
    ),
  );
}

console.log("--- 週のまとめを作るか ---");
assert(
  "飼い主の発言があれば作る",
  hasOwnerMessage([{ role: "plant" }, { role: "user" }]),
);
assert(
  "植物のセリフだけの週は作らない",
  !hasOwnerMessage([{ role: "plant" }, { role: "plant" }]),
);
assert("会話が無い週は作らない", !hasOwnerMessage([]));

console.log("--- 性格の一覧 ---");
assert(
  "アプリの性格の一覧が、サーバーの CHARACTERS と同じ",
  JSON.stringify(CHARACTER_LABELS) ===
    JSON.stringify(
      Object.fromEntries(
        Object.entries(CHARACTERS).map(([id, c]) => [id, c.name]),
      ),
    ),
);

console.log("--- 文末 ---");
for (
  const line of [
    "だよ。",
    "ありがとー",
    "だよっ",
    "うれしい～",
    "ねえ♡",
    "えっと...",
  ]
) {
  assert(`「${line}」は終わった文`, endsSentence(line));
}
assert("「お水を少し」は途中で切れた文", !endsSentence("お水を少し"));

console.log("--- 返事の定型文（#89） ---");
for (const reply of FALLBACK_REPLIES) {
  assert(
    `返事の定型文は短く、文で終わる: ${reply}`,
    [...reply].length <= 40 && endsSentence(reply),
  );
  assert(
    `返事の定型文は気分や水やりに触れない: ${reply}`,
    !/ごきげん|満足|水|のど|お日様/.test(reply),
  );
}
assert(
  "3つの定型文から選ぶ",
  fallbackReply(() => 0) === FALLBACK_REPLIES[0] &&
    fallbackReply(() => 0.99) === FALLBACK_REPLIES[2],
);

console.log(`\n結果: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
