// ingest-sensor — ESP32からのセンサーPOSTを受けるメイン関数
//
// パイプライン:
//   1. x-device-key ヘッダーでデバイスを認証
//   2. Layer 1: 異常値・欠測の棄却 + 中央値フィルタ + 快適スコア化（normalize.ts）
//   3. Layer 2: ルールベース感情判定（emotionEngine.ts）
//   4. 前回の状態と比較し、遷移していれば通知対象とする
//   5. 遷移時のみ Layer 3: Gemini Flash でセリフ生成 → LINE通知
//   6. sensor_logs / emotion_logs / conversation_logs に記録
//
// 認証: ESP32はSupabaseのJWTを持たないため、x-device-key で
//       devices テーブルを照合する自前認証（--no-verify-jwt でデプロイ）

import { createClient } from "jsr:@supabase/supabase-js@2";
import {
  CONVERSATION_WINDOW,
  MEDIAN_WINDOW,
  NOTIFY_COOLDOWN_MINUTES,
  PLANT_PROFILES,
  WATERING_DEDUP_MINUTES,
} from "../_shared/config.ts";
import { applyMedianFilter, toComfortScores } from "../_shared/normalize.ts";
import type { RawReading } from "../_shared/normalize.ts";
import {
  cooldownFor,
  evaluateEmotion,
  LastNotifiedState,
  notificationBaseline,
  PastEmotionLog,
  shouldNotify,
} from "../_shared/emotionEngine.ts";
import {
  buildPrompt,
  ConversationEntry,
  describeLlmFailure,
  enforceMessageLength,
  generateMessage,
} from "../_shared/llm.ts";
import { fallbackMessage } from "../_shared/fallback.ts";
import { pushIfLinked } from "../_shared/line.ts";
import { runDailyLightCheck } from "../_shared/dailyLightJob.ts";
import {
  loadTodayWeather,
  readWindowWeather,
} from "../_shared/dailyWeather.ts";
import { validateRawReading } from "../_shared/validation.ts";
import { detectWatering } from "../_shared/watering.ts";
import {
  chooseAngle,
  generateDistinct,
  RECENT_MESSAGES_COMPARED,
} from "../_shared/variety.ts";

// Supabase の実行環境にある。応答を返したあとも、渡した処理が終わるまで関数を動かす
declare const EdgeRuntime: { waitUntil(task: Promise<unknown>): void };

const supabase = createClient(
  requiredEnv("SUPABASE_URL"),
  requiredEnv("SUPABASE_SERVICE_ROLE_KEY"),
);

function requiredEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`環境変数 ${name} が設定されていません`);
  return value;
}

async function setNotificationClaimStatus(
  deviceId: string,
  signature: string,
  status: "completed" | "failed",
  errorMessage: string | null = null,
): Promise<void> {
  const { error } = await supabase
    .from("state_notification_slots")
    .update({
      status,
      last_error: errorMessage?.slice(0, 500) ?? null,
      updated_at: new Date().toISOString(),
    })
    .eq("device_id", deviceId)
    .eq("signature", signature);
  if (error) throw error;
}

Deno.serve(async (req: Request) => {
  try {
    if (req.method !== "POST") {
      return json({ error: "POSTメソッドのみ対応しています" }, 405);
    }

    // 1. デバイス認証
    const deviceKey = req.headers.get("x-device-key");
    if (!deviceKey) {
      return json({ error: "x-device-key ヘッダーがありません" }, 401);
    }
    if (deviceKey.length > 256) {
      return json({ error: "x-device-key が長すぎます" }, 401);
    }

    const { data: device, error: deviceError } = await supabase
      .from("devices")
      .select("id, plant_name, plant_profile, character_id, line_user_id")
      .eq("device_key", deviceKey)
      .maybeSingle();

    if (deviceError) throw deviceError;
    if (!device) {
      return json({ error: "デバイスが登録されていません" }, 401);
    }

    // 2. リクエストボディの検証
    const contentLength = Number(req.headers.get("content-length") ?? 0);
    if (Number.isFinite(contentLength) && contentLength > 16_384) {
      return json({ error: "リクエストボディが大きすぎます" }, 413);
    }

    let parsed: unknown;
    try {
      parsed = await req.json();
    } catch {
      return json({ error: "JSONの解析に失敗しました" }, 400);
    }

    // 必須は土壌水分と照度だけ。気温・湿度（BME280）は欠測を許容する。
    // BME280は間欠的に読み取り失敗するが、そのたびにPOST全体を400で
    // 落とすと土壌水分・照度まで捨ててしまう（水切れを見逃す）。
    // BME280の値が壊れているかの判定は Layer 1（normalize.ts）に一本化してある。
    const validation = validateRawReading(parsed);
    if (!validation.ok) return json({ error: validation.error }, 400);
    const current: RawReading = validation.reading;

    const profile = PLANT_PROFILES[device.plant_profile];
    if (!profile) {
      return json(
        { error: `未知の plant_profile です: ${device.plant_profile}` },
        400,
      );
    }

    // 3. Layer 1: 中央値フィルタ + 快適スコア
    const { data: historyRows, error: historyError } = await supabase
      .from("sensor_logs")
      .select("raw")
      .eq("device_id", device.id)
      .order("created_at", { ascending: false })
      .limit(MEDIAN_WINDOW - 1);
    if (historyError) throw historyError;

    const history: RawReading[] = (historyRows ?? []).map((r) =>
      r.raw as RawReading
    );
    const filtered = applyMedianFilter(history, current);

    // 欠測（センサー読み取り失敗）の記録。該当センサーの主訴は判定されず、
    // 残りのセンサーだけで判定が続行される（normalize.ts / emotionEngine.ts）。
    const degraded = filtered.missing.length > 0;
    if (degraded) {
      console.warn(
        `[${device.id}] センサー欠測: ${filtered.missing.join(", ")} ` +
          `— 該当項目の主訴は判定せず、残りのセンサーで続行します`,
      );
    }

    const comfortMid = {
      moisture: (profile.moisture.comfortLow + profile.moisture.comfortHigh) /
        2,
      temp: (profile.temp.comfortLow + profile.temp.comfortHigh) / 2,
      light: (profile.light.comfortLow + profile.light.comfortHigh) / 2,
      humidity: (profile.humidity.comfortLow + profile.humidity.comfortHigh) /
        2,
    };
    const scores = toComfortScores(filtered, profile);

    // 4. Layer 2: 感情判定 + 状態遷移の検出
    const { data: pastLogRows, error: pastLogError } = await supabase
      .from("emotion_logs")
      .select("emotion, complaint, created_at, daily_light:scores->daily_light")
      .eq("device_id", device.id)
      .order("created_at", { ascending: false })
      .limit(500);
    if (pastLogError) throw pastLogError;

    const pastLogs = (pastLogRows ?? []) as PastEmotionLog[];

    // 最後に「実際に通知した」感情ログ（クールダウン判定の基準）。
    // 直前の記録行ではなく、ユーザーが最後に受け取った通知を基準にすることで、
    // 境界付近での状態の往復による LINE 乱発を頭打ちにする（shouldNotify参照）。
    // 比べる状態には、日照の日次判定（dailyLightJob）の通知を使わない。使うと、
    // その日の光の予報・結果を「今の状態」と取り違え、今が明るいだけで「明るい
    // 場所に移してくれてありがとう」と回復の通知を送ってしまう。
    const lastNotifiedQuery = () =>
      supabase
        .from("emotion_logs")
        .select("emotion, complaint, created_at")
        .eq("device_id", device.id)
        .eq("notified", true)
        .order("created_at", { ascending: false })
        .limit(1);
    const [lastSensorResult, lastAnyResult] = await Promise.all([
      lastNotifiedQuery().is("scores->daily_light", null),
      lastNotifiedQuery(),
    ]);
    if (lastSensorResult.error) throw lastSensorResult.error;
    if (lastAnyResult.error) throw lastAnyResult.error;
    const lastNotified = notificationBaseline(
      (lastSensorResult.data?.[0] ?? null) as LastNotifiedState | null,
      lastAnyResult.data?.[0]?.created_at ?? null,
    );

    const state = evaluateEmotion(scores, filtered, comfortMid, pastLogs);
    // 欠測センサーが原因だった主訴からの「回復しました」通知だけ抑止する
    // （水やりによる水分不足の回復など、読めているセンサーの回復は通知する）
    let willNotify = shouldNotify(
      state,
      lastNotified,
      NOTIFY_COOLDOWN_MINUTES,
      filtered.missing,
    );

    // 5. sensor_logs へ記録（常に）
    const { error: sensorInsertError } = await supabase.from("sensor_logs")
      .insert({
        device_id: device.id,
        raw: current,
        filtered,
        scores,
      });
    if (sensorInsertError) throw sensorInsertError;

    // 5.5 水やりの検出。同じ水やりを、中央値が追いつくまで何度も数えない
    const dedupSince = new Date(Date.now() - WATERING_DEDUP_MINUTES * 60000);
    const { data: recentWateringRows, error: recentWateringError } =
      await supabase
        .from("watering_events")
        .select("id")
        .eq("device_id", device.id)
        .gte("created_at", dedupSince.toISOString())
        .limit(1);
    if (recentWateringError) throw recentWateringError;
    const recentlyWatered = (recentWateringRows ?? []).length > 0;
    const watering = recentlyWatered ? null : detectWatering(history, current);
    if (watering) {
      const { error: wateringInsertError } = await supabase
        .from("watering_events")
        .insert({
          device_id: device.id,
          moisture_before: watering.before,
          moisture_after: watering.after,
        });
      if (wateringInsertError) throw wateringInsertError;
    }

    // 6. 遷移時のみ Layer 3: LLM生成 → LINE通知
    const notificationSignature = JSON.stringify([
      state.emotion,
      state.complaint,
    ]);

    if (willNotify) {
      const { data: claimed, error: claimError } = await supabase.rpc(
        "claim_state_notification",
        {
          p_device_id: device.id,
          p_signature: notificationSignature,
          p_urgency: state.urgency,
          p_cooldown_minutes: cooldownFor(
            state,
            lastNotified,
            NOTIFY_COOLDOWN_MINUTES,
          ),
        },
      );
      if (claimError) throw claimError;
      if (claimed !== true) willNotify = false;
    }

    // 生成の途中で関数が止まっても状態が残るよう、通知より先に記録する
    const { data: emotionLog, error: emotionInsertError } = await supabase
      .from("emotion_logs")
      .insert({
        device_id: device.id,
        emotion: state.emotion,
        complaint: state.complaint,
        urgency: state.urgency,
        duration_hours: state.duration_hours,
        scores,
        notified: false,
      })
      .select("id")
      .single();
    if (emotionInsertError) throw emotionInsertError;

    const notify = async () => {
      try {
        const { data: convoRows, error: convoError } = await supabase
          .from("conversation_logs")
          .select("role, message, created_at")
          .eq("device_id", device.id)
          .order("created_at", { ascending: false })
          .limit(CONVERSATION_WINDOW);
        if (convoError) throw convoError;

        const { data: summaryRows, error: summaryError } = await supabase
          .from("relationship_summaries")
          .select("summary")
          .eq("device_id", device.id)
          .order("created_at", { ascending: false })
          .limit(1);
        if (summaryError) throw summaryError;

        const [plantRows, lastWateringRows, weather] = await Promise.all([
          supabase
            .from("conversation_logs")
            .select("message, angle")
            .eq("device_id", device.id)
            .eq("role", "plant")
            .order("created_at", { ascending: false })
            .limit(RECENT_MESSAGES_COMPARED),
          supabase
            .from("watering_events")
            .select("created_at")
            .eq("device_id", device.id)
            .order("created_at", { ascending: false })
            .limit(1),
          readWindowWeather(supabase),
        ]);
        if (plantRows.error) throw plantRows.error;
        // 切り口に使うだけなので、読めなくても通知は送る
        if (lastWateringRows.error) {
          console.error(
            `[${device.id}] 前の水やりを読めませんでした:`,
            lastWateringRows.error,
          );
        }
        const lastWateredAt = lastWateringRows.data?.[0]?.created_at;
        const { angle, instruction } = chooseAngle({
          complaint: state.complaint,
          urgency: state.urgency,
          justWatered: recentlyWatered || watering !== null,
          plantProfile: device.plant_profile,
          now: new Date(),
          weather,
          daysSinceWatering: lastWateredAt
            ? Math.floor((Date.now() - Date.parse(lastWateredAt)) / 86_400_000)
            : null,
          recentAngles: (plantRows.data ?? []).map((row) => row.angle),
        });

        const prompt = buildPrompt({
          plantName: device.plant_name,
          plantProfile: device.plant_profile,
          characterId: device.character_id,
          state,
          recentConversation: (convoRows ?? []) as ConversationEntry[],
          relationshipSummary: summaryRows?.[0]?.summary ?? null,
          justWatered: recentlyWatered || watering !== null,
          angleInstruction: instruction,
        });

        // 遷移通知は interactive（思考は minimal で最速寄り）。
        // 生成が失敗しても、遷移通知を落とさずテンプレで送る。
        // どちらで送ったかは conversation_logs に残す（Edge Functionのログは
        // 無料プランだと1日で消えるため、痕跡をDB側に持たせる）。
        let message: string;
        let source: "llm" | "fallback" = "llm";
        let finishReason = "STOP";
        const startedAt = Date.now();
        try {
          message = await generateDistinct(
            async (timeoutMs) =>
              enforceMessageLength(
                await generateMessage(prompt, "interactive", { timeoutMs }),
                60,
              ),
            {
              recent: (plantRows.data ?? []).map((row) => row.message),
              plantProfile: device.plant_profile,
            },
          );
        } catch (genErr) {
          console.error(
            `[${device.id}] セリフ生成に失敗、テンプレにフォールバック:`,
            genErr,
          );
          source = "fallback";
          finishReason = describeLlmFailure(genErr);
          message = fallbackMessage(
            state.complaint,
            state.emotion,
          );
        }
        const llmMs = Date.now() - startedAt;
        // LINE に届かなくても、セリフは下で記録し、アプリの吹き出しに出す。
        // 失敗の理由は通知の枠に残す（関数のログは1日で消えるため）
        const lineError = await pushIfLinked(device.line_user_id, message);
        const { error: notifiedError } = await supabase
          .from("emotion_logs")
          .update({ notified: true })
          .eq("id", emotionLog.id);
        if (notifiedError) {
          console.error(
            `[${device.id}] 通知済みの記録に失敗:`,
            notifiedError,
          );
        }

        try {
          await setNotificationClaimStatus(
            device.id,
            notificationSignature,
            "completed",
            lineError,
          );
        } catch (statusError) {
          // LINE送信後の保存失敗を再送扱いにすると二重通知になるため継続する。
          console.error(
            `[${device.id}] 通知完了状態の保存に失敗:`,
            statusError,
          );
        }

        const { error: convoInsertError } = await supabase.from(
          "conversation_logs",
        ).insert({
          device_id: device.id,
          role: "plant",
          message,
          emotion: state.emotion,
          complaint: state.complaint,
          source,
          finish_reason: finishReason,
          llm_ms: llmMs,
          angle: source === "llm" ? angle : null,
        });
        if (convoInsertError) {
          // LINE送信済みなので再送はせず、状態ログの保存を優先する。
          console.error(
            `[${device.id}] 通知会話ログの保存に失敗:`,
            convoInsertError,
          );
        }
      } catch (err) {
        try {
          await setNotificationClaimStatus(
            device.id,
            notificationSignature,
            "failed",
            String(err),
          );
        } catch (statusError) {
          console.error(
            `[${device.id}] 通知失敗状態の保存に失敗:`,
            statusError,
          );
        }
        // 想定外の失敗（DB など）はここで吸収し、状態記録自体は続行する。LINE の失敗はここに来ない
        console.error(`[${device.id}] 通知生成エラー:`, err);
      }
    };

    // 7. Layer 2b: 日照不足の日次判定（積算光量方式）
    // 状態の変化を通知しない回に呼ぶ。予告の14時台と締めの20時以降のほかはDBを叩かずに即returnする。
    // sensor_logs の insert より後に置くこと（今回のサンプルを積算に含めるため）。
    // 失敗しても通常の通知パイプラインは止めない。
    // 天気は0時と12時の枠ごとに1回だけ取り直す（毎回取ると、1回の失敗で晴れ扱いになる）
    const checkDailyLight = async () => {
      try {
        const todayWeather = await loadTodayWeather(supabase).catch((err) => {
          console.error("[weather] 今日の天気を読めませんでした:", err);
          return "unavailable" as const;
        });
        await runDailyLightCheck(supabase, device, todayWeather);
      } catch (err) {
        console.error("[dailyLight] 判定エラー:", err);
      }
    };

    // セリフの生成は1分近くかかることがある。ESP32 は20秒しか待たないので、先に応答する
    // 2つの通知が続くと、関数が止まる150秒を超えうるので、日照の判定は次の回に回す
    EdgeRuntime.waitUntil(willNotify ? notify() : checkDailyLight());

    return json({
      ok: true,
      scores,
      state,
      missing: filtered.missing, // 欠測センサー（空配列＝全センサー正常）
      watering, // 今回の点で水やりを検出したら { before, after }
      will_notify: willNotify,
    });
  } catch (err) {
    console.error("ingest-sensor 予期しないエラー:", err);
    return json({ error: "センサー値の処理に失敗しました" }, 500);
  }
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
