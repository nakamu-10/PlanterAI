// line.ts — LINE Messaging API プッシュ通知
//
// 失敗時は1回だけリトライする（429/5xx系のみ）。
// それでも失敗した場合は例外を投げ、呼び出し側でログに残す。

const LINE_PUSH_URL = "https://api.line.me/v2/bot/message/push";
const LINE_TIMEOUT_MS = 8_000;

export class LineHttpError extends Error {
  constructor(public status: number, body: string) {
    super(`LINE送信エラー: HTTP ${status} — ${body}`);
    this.name = "LineHttpError";
  }
}

// LINE がメッセージの形を受け付けなかった。届いていないので、別の形で送り直してよい
export function isRejectedByLine(err: unknown): boolean {
  return err instanceof LineHttpError && err.status === 400;
}

export interface LineFlexMessage {
  type: "flex";
  altText: string;
  contents: unknown;
}

type LineMessage = { type: "text"; text: string } | LineFlexMessage;

export async function pushLineMessage(
  lineUserId: string,
  text: string,
): Promise<void> {
  await pushLineMessages(lineUserId, [{ type: "text", text }]);
}

export async function pushLineMessages(
  lineUserId: string,
  messages: LineMessage[],
): Promise<void> {
  const token = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN");
  if (!token) {
    throw new Error("環境変数 LINE_CHANNEL_ACCESS_TOKEN が設定されていません");
  }

  const send = async (): Promise<Response> =>
    await fetch(LINE_PUSH_URL, {
      method: "POST",
      signal: AbortSignal.timeout(LINE_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`,
      },
      body: JSON.stringify({ to: lineUserId, messages }),
    });

  let res = await send();

  // レート制限(429)やLINE側の一時エラー(5xx)なら2秒待って1回だけリトライ
  if (res.status === 429 || res.status >= 500) {
    console.warn(`LINE送信失敗(HTTP ${res.status})。2秒後にリトライします`);
    await new Promise((r) => setTimeout(r, 2000));
    res = await send();
  }

  if (!res.ok) {
    const body = await res.text();
    // 400系（ユーザーIDが不正など）はリトライしても無駄なのでそのままエラーに
    throw new LineHttpError(res.status, body);
  }
}
// LINE と結んだ鉢なら送る。届かなくても（月の通数の上限など）例外にせず、理由を返す。
// セリフはアプリの吹き出しにも出すので、LINE の失敗で記録まで止めないため
export async function pushIfLinked(
  lineTo: string | null,
  text: string,
): Promise<string | null> {
  if (!lineTo) return null;
  try {
    await pushLineMessage(lineTo, text);
    return null;
  } catch (err) {
    console.error(
      "LINE に送れませんでした。アプリの吹き出しには出します:",
      err,
    );
    return String(err).slice(0, 500);
  }
}

const LINE_REPLY_URL = "https://api.line.me/v2/bot/message/reply";

export async function replyLineMessage(
  replyToken: string,
  text: string,
): Promise<void> {
  const token = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN");
  if (!token) {
    throw new Error("環境変数 LINE_CHANNEL_ACCESS_TOKEN が設定されていません");
  }

  const res = await fetch(LINE_REPLY_URL, {
    method: "POST",
    signal: AbortSignal.timeout(LINE_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
    },
    body: JSON.stringify({
      replyToken,
      messages: [{ type: "text", text }],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    // replyTokenは1回しか使えず失効もするので、リトライはしない
    throw new Error(`LINE返信エラー: HTTP ${res.status} — ${body}`);
  }
}

const LINE_LOADING_URL = "https://api.line.me/v2/bot/chat/loading/start";

// 返事を待つ間の表示を出す。返事が届くと消える。1対1のトークでだけ使える。
// 出せなくても返事はできるので、例外にしない
export async function showLoading(userId: string): Promise<void> {
  try {
    const res = await fetch(LINE_LOADING_URL, {
      method: "POST",
      signal: AbortSignal.timeout(LINE_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN")}`,
      },
      body: JSON.stringify({ chatId: userId, loadingSeconds: 60 }),
    });
    if (!res.ok) throw new LineHttpError(res.status, await res.text());
  } catch (err) {
    console.warn("LINE の入力中の表示を出せませんでした:", err);
  }
}
