// 同じ訴えでも似たセリフが続かないように、話の入り方を変え、似た文は作り直す

import { Complaint, Urgency } from "./emotionTable.ts";
import { WindowWeather } from "./weather.ts";

export type Angle =
  | "body"
  | "time"
  | "weather"
  | "lastWatering"
  | "question"
  | "species";

// 2回続けて同じ入り方にしない
export const RECENT_ANGLES_EXCLUDED = 2;
export const RECENT_MESSAGES_COMPARED = 20;
// 仮の値。言い換えただけの2文は約0.6、別の話は0.1未満だった
export const SIMILARITY_LIMIT = 0.4;
const MAX_ATTEMPTS = 3;
// Supabase の無料枠は150秒で関数を止める。状態の変化と日照の通知が続けて
// 動いても収まり、通知の枠を取り直せる2分よりも短くする
const BUDGET_MS = 55_000;
const ATTEMPT_TIMEOUT_MS = 25_000;
const MIN_REMAINING_MS = 10_000;

const WEATHER_WORDS: Record<WindowWeather, string> = {
  sunny: "晴れ",
  cloudy: "くもり",
  rain: "雨",
  snow: "雪",
};

const SPECIES_WORDS: Record<string, string> = {
  cactus: "トゲ、ずんぐりした体",
  calathea: "葉の模様、大きな葉",
  everfresh: "細かい葉",
  pothos: "のびるつる、葉っぱ",
};

export interface AngleContext {
  complaint: Complaint | null;
  urgency: Urgency;
  justWatered: boolean;
  plantProfile: string;
  now: Date;
  weather: WindowWeather | null;
  daysSinceWatering: number | null;
  recentAngles: (string | null)[];
}

// 指示しても言うことがある、センサーで分からない見た目の言葉
const UNSEEN_LOOKS =
  /丸ま|まるま|しおれ|しなび|しなしな|パリパリ|ぱりぱり|カピカピ|かぴかぴ|カサカサ|かさかさ|葉先/;

function timeOfDay(now: Date): string {
  const hour = (now.getUTCHours() + 9) % 24;
  if (hour >= 5 && hour < 11) return "朝";
  if (hour >= 11 && hour < 16) return "昼";
  if (hour >= 16 && hour < 19) return "夕方";
  return "夜";
}

// 事実が無い切り口は null にして、くじから外す（作り話をさせない）
function angleHints(context: AngleContext): Record<Angle, string | null> {
  const { complaint, weather, daysSinceWatering } = context;
  const species = SPECIES_WORDS[context.plantProfile];
  return {
    body: "いま体で感じていることから話し始める",
    time: `いまが${timeOfDay(context.now)}であることから話し始める`,
    weather: weather
      ? `今日の天気の予報が${WEATHER_WORDS[weather]}であることから話し始める`
      : null,
    lastWatering: complaint === "水分不足" && daysSinceWatering
      ? `最後に水をもらってから${daysSinceWatering}日たつことから話し始める`
      : null,
    question: "飼い主への短い質問から話し始める",
    species: species ? `自分の体の特徴（${species}）に触れて話す` : null,
  };
}

// 指定しないと、危険なときも「お水をもらえるかな？」のような穏やかな文になる
const HURRY =
  "- 危ない状態です。飼い主を責めずに、急いでいることが分かる言い方にしてください。";

export function chooseAngle(
  context: AngleContext,
  random: () => number = Math.random,
): { angle: Angle | null; instruction: string } {
  // 危険なときは、天気の話や質問を挟まず用件を伝える
  if (context.urgency === "high") {
    // 水やりの直後は、値が追いつくまで水分不足のままなので、急かさない
    const watered = context.justWatered && context.complaint === "水分不足";
    return { angle: null, instruction: watered ? "" : HURRY };
  }
  const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)];
  // 返事や定型文の行は切り口が無いので、数に入れない
  const recent = context.recentAngles.filter(Boolean)
    .slice(0, RECENT_ANGLES_EXCLUDED);
  const hints = angleHints(context);
  const angle = pick(
    (Object.keys(hints) as Angle[]).filter((key) =>
      hints[key] !== null && !recent.includes(key)
    ),
  );
  // 元気になったときは、頼むことがない
  const styles = context.complaint
    ? ["お願いする", "ひとりごとのように言う", "様子を実況する"]
    : ["ひとりごとのように言う", "様子を実況する"];
  // 質問から始めるときに言い方も指定すると、食い違う
  const style = angle === "question"
    ? ""
    : `言い方は「${pick(styles)}」にする。`;
  return {
    angle,
    instruction: `- ${hints[angle]}。${style}`,
  };
}

function bigrams(text: string): Set<string> {
  const chars = [...text.replace(/[。、！？!?…\s]/g, "")];
  return new Set(chars.slice(1).map((char, i) => chars[i] + char));
}

/** 2文字ずつの組の重なり（0〜1） */
export function similarity(a: string, b: string): number {
  const left = bigrams(a);
  const right = bigrams(b);
  const shared = [...left].filter((pair) => right.has(pair)).length;
  const total = left.size + right.size - shared;
  return total === 0 ? 0 : shared / total;
}

/**
 * 最近のセリフに似ていない文を作る。時間切れなどで失敗しても、時間が残って
 * いれば作り直す。generateMessage の中の再試行が同じ時間を使うので、
 * 1回に渡すのは残り時間の半分まで
 */
export async function generateDistinct(
  generate: (timeoutMs: number) => Promise<string>,
  opts: {
    recent: string[];
    plantProfile: string;
    now?: () => number;
  },
): Promise<string> {
  const now = opts.now ?? Date.now;
  const startedAt = now();
  const candidates: { message: string; score: number }[] = [];
  let lastError: unknown = new Error("使えるセリフを作れませんでした");
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const remaining = BUDGET_MS - (now() - startedAt);
    if (remaining < MIN_REMAINING_MS) break;
    let message: string;
    try {
      message = await generate(
        Math.min(ATTEMPT_TIMEOUT_MS, Math.floor(remaining / 2)),
      );
    } catch (error) {
      console.warn(`[variety] ${attempt + 1}回目の生成に失敗:`, error);
      lastError = error;
      continue;
    }
    // 指示しても葉の話をすることがある
    if (
      UNSEEN_LOOKS.test(message) ||
      (opts.plantProfile === "cactus" &&
        message.replace(/言葉|紅葉/g, "").includes("葉"))
    ) {
      console.warn(`[variety] 葉や見た目の話を捨てました: ${message}`);
      continue;
    }
    const score = Math.max(
      0,
      ...opts.recent.map((past) => similarity(message, past)),
    );
    if (score < SIMILARITY_LIMIT) return message;
    candidates.push({ message, score });
  }
  const best = candidates.sort((a, b) => a.score - b.score)[0];
  if (!best) throw lastError;
  return best.message;
}
