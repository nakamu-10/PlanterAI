// セリフの切り口と、似た文の作り直し
import {
  AngleContext,
  chooseAngle,
  generateDistinct,
  similarity,
  SIMILARITY_LIMIT,
} from "../supabase/functions/_shared/variety.ts";

let pass = 0, fail = 0;
function assert(name: string, cond: boolean) {
  if (cond) pass++;
  else fail++;
  console.log(`${cond ? "PASS" : "FAIL"} ${name}`);
}

const context: AngleContext = {
  complaint: "水分不足",
  urgency: "medium",
  justWatered: false,
  plantProfile: "cactus",
  now: new Date("2026-12-31T22:00:00Z"),
  weather: null,
  daysSinceWatering: null,
  recentAngles: [],
};

// random を端から端まで動かして、選ばれうる指示を全部集める
const all = (overrides: Partial<AngleContext>) =>
  Array.from(
    { length: 60 },
    (_, i) => chooseAngle({ ...context, ...overrides }, () => i / 60),
  );
const angles = (overrides: Partial<AngleContext>) =>
  new Set(all(overrides).map((result) => result.angle));

assert(
  "事実が無い天気と水やりは選ばない",
  !angles({}).has("weather") && !angles({}).has("lastWatering"),
);
assert(
  "事実があれば選ぶ",
  angles({ weather: "rain", daysSinceWatering: 3 }).has("weather") &&
    angles({ daysSinceWatering: 3 }).has("lastWatering"),
);
assert(
  "水やりの話は、水分不足のときだけ",
  !angles({ complaint: "湿度低すぎ", daysSinceWatering: 3 }).has(
    "lastWatering",
  ),
);
assert(
  "直近2回の切り口は外し、3回前は戻す",
  [...angles({ recentAngles: ["body", "time", "question"] })].sort().join() ===
    "question,species",
);
assert(
  "切り口の無い行は、直近に数えない",
  !angles({ recentAngles: [null, null, "body"] }).has("body"),
);
assert(
  "サボテンには葉の特徴を渡さない",
  all({}).every((r) => !r.instruction.includes("葉")),
);
assert(
  "時刻は日本時間で言う",
  all({}).some((r) => r.instruction.includes("いまが朝")),
);
assert(
  "元気になったときは、お願いさせない",
  all({ complaint: null }).every((r) => !r.instruction.includes("お願い")),
);

const danger = chooseAngle({ ...context, urgency: "high" });
assert(
  "危険なときは、切り口の代わりに急ぎの言い方を指示する",
  danger.angle === null && danger.instruction.includes("急いでいる"),
);
assert(
  "水やりの直後は、水分不足でも急かさない",
  chooseAngle({ ...context, urgency: "high", justWatered: true })
    .instruction === "",
);

assert(
  "水やりの直後でも、水分不足でなければ急かす",
  chooseAngle({
    ...context,
    urgency: "high",
    justWatered: true,
    complaint: "温度低すぎ",
  }).instruction.includes("急いでいる"),
);
assert(
  "センサーで分からない見た目を言う文は捨てる",
  await generateDistinct(
    fake(["葉っぱが丸まっちゃうの。", "のどがかわいたの。"]).generate,
    { recent: [], plantProfile: "calathea" },
  ) === "のどがかわいたの。",
);

assert(
  "葉を閉じる話をさせない",
  all({ plantProfile: "everfresh" }).every((r) =>
    !r.instruction.includes("閉じる")
  ),
);

const cold =
  "2時間前にも言ったけどやっぱりお部屋が寒いの。あたたかいところに置いてほしいな。";
const coldAgain =
  "2時間前にも言ったけど、やっぱりまだお部屋が寒いの。あたたかい場所に連れていってほしいな。";
assert("言い換えただけの文は似ている", similarity(cold, coldAgain) > 0.4);
assert(
  "別の話は似ていない",
  similarity(cold, "今日は雨でお日様が出なかったの。") < SIMILARITY_LIMIT,
);

// 呼ぶたびに次の文を返し、かかった時間だけ時計を進める
function fake(messages: string[], stepMs = 1000) {
  let clock = 0;
  const timeouts: number[] = [];
  return {
    timeouts,
    now: () => clock,
    generate: (timeoutMs: number) => {
      timeouts.push(timeoutMs);
      clock += stepMs;
      const next = messages[timeouts.length - 1];
      return next
        ? Promise.resolve(next)
        : Promise.reject(new Error("timeout"));
    },
  };
}
const run = (
  llm: ReturnType<typeof fake>,
  recent: string[],
  plantProfile = "calathea",
) =>
  generateDistinct(llm.generate, {
    recent,
    plantProfile,
    now: llm.now,
  });

const redo = fake([coldAgain, "根っこまで冷えてきたよ。"]);
assert(
  "似た文は作り直す",
  await run(redo, [cold]) === "根っこまで冷えてきたよ。",
);

const timedOut = fake(["", "根っこまで冷えてきたよ。"], 25_000);
assert(
  "時間切れでも、時間が残っていれば作り直す",
  await run(timedOut, []) === "根っこまで冷えてきたよ。",
);
assert(
  "1回は25秒まで、残りが少なければその半分で打ち切る",
  timedOut.timeouts.join() === "25000,15000",
);

const slow = fake([coldAgain, "根っこまで冷えてきたよ。"], 50_000);
assert(
  "時間が無ければ、似ていても使う",
  await run(slow, [cold]) === coldAgain && slow.timeouts.length === 1,
);
assert(
  "作り直しに失敗したら、前の文を使う",
  await run(fake([coldAgain]), [cold]) === coldAgain,
);
assert(
  "サボテンの葉の話は捨てる",
  await run(fake(["葉が寒いよ。", "体が冷えたよ。"]), [], "cactus") ===
    "体が冷えたよ。",
);
assert(
  "「言葉」は葉の話にしない",
  await run(fake(["言葉が寒いよ。"]), [], "cactus") === "言葉が寒いよ。",
);
assert(
  "質問の切り口では、言い方を指定しない",
  all({}).filter((r) => r.angle === "question").every((r) =>
    !r.instruction.includes("言い方")
  ),
);
assert(
  "使える文が無ければ失敗にして、定型文に任せる",
  await run(fake(["葉が寒いよ。"]), [], "cactus").then(
    () => false,
    () => true,
  ),
);

console.log(`\n結果: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
