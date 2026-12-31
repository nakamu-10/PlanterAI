import { createClient } from "jsr:@supabase/supabase-js@2";
import {
  type ConversationDevice,
  createReply,
  type Reply,
  saveExchange,
} from "../_shared/conversation.ts";
import { fallbackReply } from "../_shared/fallback.ts";
import { replyLineMessage, showLoading } from "../_shared/line.ts";
import {
  isGroupTalk,
  type LineSource,
  type LineTextMessage,
  mentionsBot,
  pickDevice,
  talkIdOf,
  withoutBotMention,
} from "../_shared/lineTalk.ts";

// Supabase の実行環境にある。応答を返したあとも、渡した処理が終わるまで関数を動かす
declare const EdgeRuntime: { waitUntil(task: Promise<unknown>): void };

const supabase = createClient(
  requiredEnv("SUPABASE_URL"),
  requiredEnv("SUPABASE_SERVICE_ROLE_KEY"),
);

interface LineEvent {
  webhookEventId?: string;
  type?: string;
  replyToken?: string;
  source?: LineSource;
  message?: LineTextMessage & { type?: string };
}

function requiredEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`環境変数 ${name} が設定されていません`);
  return value;
}

async function verifySignature(
  body: string,
  signature: string | null,
  secret: string,
): Promise<boolean> {
  if (!signature) return false;

  let signatureBytes: Uint8Array<ArrayBuffer>;
  try {
    signatureBytes = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0));
  } catch {
    return false;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );

  return await crypto.subtle.verify(
    "HMAC",
    key,
    signatureBytes,
    new TextEncoder().encode(body),
  );
}

async function claimEvent(eventId: string): Promise<boolean> {
  const { data, error } = await supabase.rpc("claim_webhook_event", {
    p_event_id: eventId,
  });
  if (error) throw error;
  return data === true;
}

async function setEventStatus(
  eventId: string,
  status: "completed" | "failed",
  errorMessage: string | null = null,
): Promise<void> {
  const { error } = await supabase
    .from("processed_webhook_events")
    .update({
      status,
      last_error: errorMessage?.slice(0, 500) ?? null,
      updated_at: new Date().toISOString(),
    })
    .eq("event_id", eventId);
  if (error) throw error;
}

interface ReplyTarget {
  device: ConversationDevice;
  talkId: string;
  replyToken: string;
  plantText: string;
  group: boolean;
}

// 返事をしないイベントなら null
async function findReplyTarget(event: LineEvent): Promise<ReplyTarget | null> {
  // グループと鉢を結ぶのは SQL で行う（README の「家族のグループと結ぶ」）。
  // そのときに使うグループの ID を、ログで分かるようにしておく
  if (event.type === "join") {
    console.log("LINE のグループに招待されました:", talkIdOf(event.source));
    return null;
  }
  if (event.type !== "message" || event.message?.type !== "text") {
    console.log("非対応のイベント種別をスキップ:", event.type ?? "unknown");
    return null;
  }

  const talkId = talkIdOf(event.source);
  const userText = event.message.text;
  const replyToken = event.replyToken;
  if (!talkId || typeof userText !== "string" || !replyToken) {
    throw new Error("LINEイベントの必須項目が不足しています");
  }

  // 1つのトーク（家族のグループなど）に、複数の鉢を結べる
  const { data: devices, error: deviceError } = await supabase
    .from("devices")
    .select("id, plant_name, plant_profile, character_id")
    .eq("line_user_id", talkId)
    .order("created_at", { ascending: true });
  if (deviceError) throw deviceError;
  const group = isGroupTalk(event.source);
  const device = pickDevice(devices ?? [], userText, {
    group,
    mentioned: mentionsBot(event.message),
  });
  if (!device) {
    console.log("返事をする鉢のないLINEイベントをスキップしました");
    return null;
  }

  // 「@PlanterAI」は植物への言葉ではないので、Gemini にも記録にも渡さない
  const plantText = withoutBotMention(event.message) || userText;
  return { device, talkId, replyToken, plantText, group };
}

async function sendReply(
  { device, talkId, replyToken, plantText, group }: ReplyTarget,
): Promise<void> {
  // 返信用のトークンは1分で切れるので、表示が出るのを待たずに返事を作り始める
  if (!group) showLoading(talkId);
  let reply: Reply;
  try {
    reply = await createReply(supabase, device, plantText);
  } catch (err) {
    // 応答は済んでいて LINE からの再送が無いので、もう一度話してもらう
    await replyLineMessage(replyToken, fallbackReply());
    throw err;
  }
  await replyLineMessage(replyToken, reply.text);
  await saveExchange(supabase, device.id, plantText, reply);

  console.log(`[${device.id}] LINE返信を送信しました`);
}

async function finishEvent(eventId: string, err?: unknown): Promise<void> {
  if (err) console.error(`Webhookイベント ${eventId} の処理に失敗:`, err);
  try {
    await setEventStatus(
      eventId,
      err ? "failed" : "completed",
      err ? String(err) : null,
    );
  } catch (statusErr) {
    console.error("Webhookイベントの状態を保存できませんでした:", statusErr);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { "Allow": "POST" },
    });
  }

  const body = await req.text();
  const validSignature = await verifySignature(
    body,
    req.headers.get("x-line-signature"),
    requiredEnv("LINE_CHANNEL_SECRET"),
  );
  if (!validSignature) {
    console.error("LINE署名検証に失敗しました");
    return new Response("Unauthorized", { status: 401 });
  }

  let payload: { events?: LineEvent[] };
  try {
    payload = JSON.parse(body);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  let failed = false;
  const tasks: Promise<void>[] = [];
  for (const event of Array.isArray(payload.events) ? payload.events : []) {
    const eventId = event.webhookEventId;
    if (!eventId) {
      console.error("webhookEventIdのないイベントを受信しました");
      failed = true;
      continue;
    }

    try {
      if (!await claimEvent(eventId)) {
        console.log("処理済み、または処理中のイベントをスキップ:", eventId);
        continue;
      }
    } catch (err) {
      failed = true;
      console.error(`Webhookイベント ${eventId} を受け取れませんでした:`, err);
      continue;
    }

    // 鉢を探すところまでは応答の前に済ませ、失敗したら LINE に再送してもらう
    try {
      const target = await findReplyTarget(event);
      tasks.push(
        (target ? sendReply(target) : Promise.resolve()).then(
          () => finishEvent(eventId),
          (err) => finishEvent(eventId, err),
        ),
      );
    } catch (err) {
      failed = true;
      await finishEvent(eventId, err);
    }
  }
  // 返事の生成は40秒かかることがあるので、先に LINE に応答する
  EdgeRuntime.waitUntil(Promise.all(tasks));

  // 再送では、終わったイベントと返事を作っているイベントをとばす
  return new Response(failed ? "Retry" : "OK", { status: failed ? 500 : 200 });
});
