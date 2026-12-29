"use client";

import { useEffect, useState, type FormEvent } from "react";
import { PLAN_LIMITS, studyCreationSchema, type Plan } from "@valostudy/schema";
import { Button } from "./ui/button";
import { authClient } from "../lib/auth-client";


type BillingStatus = {
  plan: Plan;
  usage: {
    canCreate: boolean;
    nextAvailableAt: string | null;
  };
};

async function jsonRequest(url: string, body?: unknown) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(json.error ?? "Request failed");
  return json;
}

function formatBytes(bytes: number) {
  if (!bytes) return "";
  const gib = bytes / 1024 ** 3;
  if (gib >= 1) return `${gib.toFixed(gib >= 10 ? 0 : 1)} GiB`;
  const mib = bytes / 1024 ** 2;
  return `${mib.toFixed(mib >= 10 ? 0 : 1)} MiB`;
}

function mimeTypeFor(file: File) {
  switch (file.type) {
    case "video/mp4":
    case "video/webm":
    case "video/quicktime":
    case "video/x-matroska":
    case "video/x-msvideo":
      return file.type;
  }
  const extension = file.name.split(".").pop()?.toLowerCase();
  if (extension === "mkv") return "video/x-matroska";
  if (extension === "mov") return "video/quicktime";
  if (extension === "webm") return "video/webm";
  if (extension === "avi") return "video/x-msvideo";
  return "video/mp4";
}

async function browserVideoDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    const url = URL.createObjectURL(file);
    let settled = false;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), 5000);
    video.preload = "metadata";
    video.onloadedmetadata = () => finish(Number.isFinite(video.duration) ? video.duration : null);
    video.onerror = () => finish(null);
    video.src = url;
  });
}

export function UploadForm() {
  const { data: session, isPending } = authClient.useSession();
  const [game, setGame] = useState<"valorant" | "league_of_legends">("valorant");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [studyUrl, setStudyUrl] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [billing, setBilling] = useState<BillingStatus | null>(null);
  const [authMode, setAuthMode] = useState<"signin" | "signup">("signin");
  const sessionUserId = session?.user.id;
  const limits = PLAN_LIMITS[billing?.plan ?? "free"];

  async function refreshBilling() {
    if (!sessionUserId) {
      setBilling(null);
      return;
    }
    const response = await fetch("/api/billing/status", { cache: "no-store" });
    if (response.ok) setBilling(await response.json() as BillingStatus);
  }

  useEffect(() => {
    let active = true;
    if (!sessionUserId) return;
    void fetch("/api/billing/status", { cache: "no-store" }).then(async (response) => {
      if (active && response.ok) setBilling(await response.json() as BillingStatus);
    });
    return () => { active = false; };
  }, [sessionUserId]);

  async function authenticate(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    setBusy(true);
    setMessage("");
    try {
      const input = {
        email: String(data.get("email")),
        password: String(data.get("password")),
        name: String(data.get("name")),
      };
      const signingUp = data.get("mode") === "signup";
      const result = signingUp
        ? await authClient.signUp.email({
            ...input,
            termsAccepted: data.get("termsAccepted") === "on",
            privacyAccepted: data.get("privacyAccepted") === "on",
            callbackURL: "/account",
          })
        : await authClient.signIn.email(input);
      if (result.error) {
        if (!signingUp && result.error.status === 403) {
          throw new Error("メール認証が必要です。確認メールを再送しました。");
        }
        throw new Error(result.error.message);
      }
      if (signingUp) {
        const currentSession = await authClient.getSession();
        if (!currentSession.data) {
          window.location.assign("/verify-email");
          return;
        }
      }
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "ログイン失敗");
    } finally {
      setBusy(false);
    }
  }

  async function signInWithPasskey() {
    setBusy(true);
    setMessage("");
    try {
      const result = await authClient.signIn.passkey({});
      if (result.error) throw new Error(result.error.message);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "パスキーログインに失敗しました");
    } finally {
      setBusy(false);
    }
  }

  async function upload(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setMessage("");
    setStudyUrl("");
    setUploadProgress(0);
    const data = new FormData(e.currentTarget);

    try {
      const file = data.get("video");
      if (!(file instanceof File) || !file.size) throw new Error("試合録画を選択してください");
      if (billing?.usage.canCreate === false)
        throw new Error(billing.usage.nextAvailableAt
          ? `次のStudyは ${new Date(billing.usage.nextAvailableAt).toLocaleString("ja-JP")} から作成できます`
          : "現在のプラン上限に達しています");
      if (file.size > limits.maxUploadBytes)
        throw new Error(`このプランでは動画は最大 ${limits.maxUploadBytes / 1024 ** 3} GiB です`);

      const native = data.get("fps") === "native";
      const fps = native ? 60 : Number(data.get("fps"));
      if (native && !limits.nativeFrames) throw new Error("元フレーム抽出はCoach限定です");
      if (fps > limits.maxFps)
        throw new Error(`このプランでは最大 ${limits.maxFps} FPS です`);
      const duration = await browserVideoDuration(file);
      if (duration !== null) {
        if (duration > limits.maxVideoSeconds)
          throw new Error(`このプランでは録画は最大 ${limits.maxVideoSeconds / 3600} 時間です`);
        if (!native && limits.maxFrames !== null && Math.ceil(duration * fps) > limits.maxFrames)
          throw new Error("この録画ではフレーム数が多すぎます。抽出間隔を長くしてください");
      }

      const input = studyCreationSchema.parse({
        player: {
          rank: data.get("rank"),
          ...(game === "league_of_legends"
            ? { game, champion: data.get("champion"), role: data.get("role") }
            : { sensitivity: { dpi: Number(data.get("dpi")), inGame: Number(data.get("inGame")) } }),
          videoSettings: {
            resolution: data.get("resolution"),
            refreshHz: Number(data.get("refreshHz")),
            fpsLimit: Number(data.get("fpsLimit")),
            vsync: data.get("vsync") === "on",
            displayMode: data.get("displayMode"),
            graphics: data.get("graphics"),
          },
          context: data.get("context"),
        },
        visibility: data.get("visibility"),
        video: { size: file.size, mimeType: mimeTypeFor(file) },
        processing: { fps, ...(native ? { native: true as const } : {}) },
      });

      const created = await jsonRequest("/api/studies", input) as {
        studyId: string;
        url: string;
        partBytes: number;
        partCount: number;
      };
      let nextPart = 1;
      let completedParts = 0;
      const uploadPart = async (part: number) => {
        for (let attempt = 0; attempt < 3; attempt++) {
          const signed = await jsonRequest(`/api/uploads/${created.studyId}/parts`, {
            partNumber: part,
          }) as { url: string };
          try {
            const response = await fetch(signed.url, {
              method: "PUT",
              body: file.slice((part - 1) * created.partBytes, part * created.partBytes),
            });
            if (response.ok) return;
          } catch {
            // Bounded retry re-signs this part.
          }
        }
        throw new Error(`パート ${part} のアップロードに失敗しました`);
      };

      const workerCount = Math.min(4, created.partCount);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        for (;;) {
          const part = nextPart++;
          if (part > created.partCount) return;
          await uploadPart(part);
          completedParts += 1;
          const percent = Math.round((completedParts / created.partCount) * 100);
          setUploadProgress(percent);
          setMessage(`試合録画をアップロード中 · ${percent}%`);
        }
      }));

      setMessage("アップロード完了。フレーム生成キューへ登録しています。");
      await jsonRequest(`/api/uploads/${created.studyId}/complete`);
      setStudyUrl(created.url);
      setUploadProgress(100);
      setMessage("アップロード完了。Studyページで処理状況を確認できます。処理完了後、元動画は自動で削除されます。");
      await refreshBilling();
    } catch (e) {
      setUploadProgress(0);
      setMessage(e instanceof Error ? e.message : "アップロード失敗");
    } finally {
      setBusy(false);
    }
  }

  if (!session) {
    return <section className="auth-card">
      <div className="section-heading compact">
        <div>
          <p className="section-index">ACCOUNT</p>
          <h2>Studyを作成するにはログイン</h2>
        </div>
        <p className="section-copy">設定と録画をあなたのStudyとして安全に管理します。</p>
      </div>
      <form className="auth-grid" onSubmit={authenticate}>
        <label>
          <span className="field-label">操作</span>
          <select
            name="mode"
            aria-label="操作"
            value={authMode}
            onChange={(event) => setAuthMode(event.currentTarget.value as "signin" | "signup")}
          >
            <option value="signin">ログイン</option>
            <option value="signup">新規登録</option>
          </select>
        </label>
        <label>
          <span className="field-label">表示名</span>
          <input name="name" aria-label="表示名" defaultValue="Player" required maxLength={100} autoComplete="name" />
        </label>
        <label>
          <span className="field-label">メール</span>
          <input name="email" aria-label="メール" type="email" required autoComplete="email" />
        </label>
        <label>
          <span className="field-label">パスワード（12文字以上）</span>
          <input name="password" aria-label="パスワード（12文字以上）" type="password" required minLength={12} autoComplete="current-password" />
        </label>
        {authMode === "signup" && <div className="consent-box">
          <label className="consent-row">
            <input name="termsAccepted" type="checkbox" required />
            <span>
              <a href="/terms" target="_blank" rel="noreferrer">利用規約</a>に同意します
            </span>
          </label>
          <label className="consent-row">
            <input name="privacyAccepted" type="checkbox" required />
            <span>
              <a href="/privacy" target="_blank" rel="noreferrer">プライバシーポリシー</a>に同意します
            </span>
          </label>
          <p className="field-hint">アカウント作成には両方への同意が必要です。サブアカウントの作成は禁止されています。</p>
        </div>}
        <div className="form-actions">
          <Button className="primary-button" disabled={busy || isPending}>続ける</Button>
        </div>
      </form>
      <div className="auth-divider"><span>または</span></div>
      <Button
        className="secondary-button passkey-login-button"
        variant="outline"
        disabled={busy || isPending}
        onClick={() => void signInWithPasskey()}
      >
        パスキーでログイン
      </Button>
      <p className="field-hint">新規登録ではメールアドレス確認後にログインできます。</p>
      <p className="status-line" role="status">{message}</p>
    </section>;
  }

  return <>
    <div className="session-bar">
      <div>
        <span className="session-label">SIGNED IN</span>
        <strong>{session.user.email}</strong>
      </div>
      <div className="session-actions">
        <a className="account-link" href="/account">マイページ</a>
        <Button
          className="secondary-button"
          variant="outline"
          disabled={busy}
          onClick={() => void authClient.signOut()}
        >
          ログアウト
        </Button>
      </div>
    </div>

    <form className="study-form" onSubmit={upload}>
      <fieldset className="study-section" disabled={busy}>
        <legend><span>01</span> プレイヤー設定</legend>
        <div className="section-heading">
          <div>
            <h2>環境を、推測ではなく証拠として残す。</h2>
          </div>
          <p className="section-copy">センシ、描画設定、現在の課題まで。AIがプレイだけを見て誤読しないための前提情報です。</p>
        </div>

        <label>
          <span className="field-label">ゲームタイトル</span>
          <select name="game" value={game} onChange={(event) => setGame(event.target.value === "league_of_legends" ? "league_of_legends" : "valorant")}>
            <option value="valorant">VALORANT</option>
            <option value="league_of_legends">League of Legends</option>
          </select>
        </label>
        <div className="field-grid two-columns">
          <label>
            <span className="field-label">現在のランク</span>
            <select key={game} name="rank" defaultValue={game === "valorant" ? "Platinum 3" : "Unranked"}>
              {(game === "valorant"
                ? ["Unranked", ...["Iron", "Bronze", "Silver", "Gold", "Platinum", "Diamond", "Ascendant", "Immortal"].flatMap((rank) => [1, 2, 3].map((division) => `${rank} ${division}`)), "Radiant"]
                : ["Unranked", ...["Iron", "Bronze", "Silver", "Gold", "Platinum", "Emerald", "Diamond"].flatMap((rank) => [4, 3, 2, 1].map((division) => `${rank} ${division}`)), "Master", "Grandmaster", "Challenger"])
                .map((rank) => <option key={rank}>{rank}</option>)}
            </select>
          </label>
          {game === "league_of_legends" ? <>
            <label>
              <span className="field-label">チャンピオン</span>
              <input name="champion" required maxLength={80} placeholder="例: ヨネ" />
            </label>
            <label>
              <span className="field-label">ロール</span>
              <select name="role" defaultValue="top">
                <option value="top">TOP</option><option value="jungle">JG</option><option value="mid">MID</option><option value="adc">ADC</option><option value="support">SUP</option>
              </select>
            </label>
          </> : <>
          <label>
            <span className="field-label">DPI</span>
            <input name="dpi" type="number" min={50} max={64000} defaultValue={1600} required />
          </label>
          <label>
            <span className="field-label">ゲーム内センシ</span>
            <input name="inGame" type="number" min={0.001} max={20} step="any" defaultValue={0.1} required />
          </label>
          </>}
          <label>
            <span className="field-label">解像度</span>
            <input name="resolution" defaultValue="1920x1080" required pattern="[1-9][0-9]{2,3}x[1-9][0-9]{2,3}" />
          </label>
          <label>
            <span className="field-label">リフレッシュレート (Hz)</span>
            <input name="refreshHz" type="number" min={30} max={1000} defaultValue={144} required />
          </label>
          <label>
            <span className="field-label">FPS上限（0 = 無制限）</span>
            <input name="fpsLimit" type="number" min={0} max={2000} defaultValue={0} required />
          </label>
          <label>
            <span className="field-label">V-Sync</span>
            <select name="vsync">
              <option value="off">OFF</option>
              <option value="on">ON</option>
            </select>
          </label>
          <label>
            <span className="field-label">表示モード</span>
            <select name="displayMode">
              <option value="fullscreen">Fullscreen</option>
              <option value="borderless">Borderless</option>
              <option value="windowed">Windowed</option>
            </select>
          </label>
        </div>

        <label>
          <span className="field-label">画質・Reflexなど</span>
          <input
            name="graphics"
            aria-label="画質・Reflexなど"
            placeholder="例: 全低 / Reflex ON+Boost / G-SYNC ON"
            required
            maxLength={1000}
          />
        </label>
        <label>
          <span className="field-label">{game === "valorant" ? "マップ・エージェント・状況・見てほしい点" : "対面・パッチ・試合情報・見てほしい点"}</span>
          <textarea
            name="context"
            rows={4}
            maxLength={6000}
            placeholder={game === "valorant" ? "例: アセント / クローヴ。撃ち合い、クロスヘアプレイスメント、フラッシュ回避を重点的に見てほしい。" : "例: TOPヨネ vs ダリウス。Lv.3のソロキルとウェーブ管理、購入順を重点的に見てほしい。"}
          />
        </label>
      </fieldset>

      <fieldset className="study-section upload-section" disabled={busy}>
        <legend><span>02</span> 試合録画</legend>
        <div className="section-heading">
          <div>
            <h2>切り抜きではなく、試合全体を見る。</h2>
          </div>
          <p className="section-copy">開始秒・終了秒の指定はありません。録画の先頭から末尾までをサンプリングします。</p>
        </div>

        <label className="file-field">
          <span className="field-label">試合全体の録画（最大{limits.maxUploadBytes / 1024 ** 3} GiB）</span>
          <input
            name="video"
            aria-label={`試合全体の録画（最大${limits.maxUploadBytes / 1024 ** 3} GiB）`}
            type="file"
            accept=".mp4,.mkv,.mov,.webm,.avi"
            required
            onChange={(event) => setSelectedFile(event.currentTarget.files?.[0] ?? null)}
          />
          <span className="file-meta">
            {selectedFile
              ? `${selectedFile.name} · ${formatBytes(selectedFile.size)}`
              : `MP4 / MKV / MOV / WebM / AVI · 最大${limits.maxVideoSeconds / 3600}時間`}
          </span>
        </label>

        <div className="retention-note">
          <span className="retention-mark">TEMPORARY SOURCE</span>
          <div>
            <strong>元動画は保存し続けません。</strong>
            <p>フレームの生成と保存が完了した直後に、アップロードした試合録画をオブジェクトストレージから削除します。</p>
          </div>
        </div>

        <div className="field-grid two-columns">
          <label>
            <span className="field-label">フレーム抽出間隔</span>
            <select name="fps" aria-label="フレーム抽出間隔" defaultValue="0.5">
              <option value="0.25">4秒ごと · 軽量</option>
              <option value="0.5">2秒ごと · 推奨</option>
              <option value="1">1秒ごと · 高密度</option>
              <option value="2">2 FPS · 0.5秒ごと</option>
              <option value="5">5 FPS · 0.2秒ごと</option>
              <option value="10">10 FPS · 100msごと</option>
              <option value="15">15 FPS · 約67msごと</option>
              <option value="30">30 FPS · 約33msごと</option>
              <option value="60">60 FPS · 約17msごと</option>
              {limits.nativeFrames && <option value="native">元動画の全フレーム · Coach</option>}
            </select>
            <span className="field-hint">このプランは最大 {limits.maxFps} FPS（固定FPS抽出）。{limits.maxFrames === null ? "フレーム枚数上限なし。" : `最大 ${limits.maxFrames.toLocaleString()} フレーム、60 FPSでは最大 ${Math.floor(limits.maxFrames / 60 / 60)} 分。`}固定FPSが元動画より高い場合は画像が重複します。{limits.nativeFrames && " 元フレーム抽出は元動画のFPSを維持します。"}</span>
          </label>
          <label>
            <span className="field-label">公開範囲</span>
            <select name="visibility" aria-label="公開範囲">
              <option value="private">非公開 · 自分のみ</option>
              <option value="public">公開 · AIがログインなしで取得可能</option>
            </select>
            <span className="field-hint">公開Studyではフレーム・設定・状況メモをURLから閲覧できます。</span>
          </label>
        </div>

        {busy && uploadProgress > 0 && <div className="progress-wrap" aria-label="アップロード進捗">
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${uploadProgress}%` }} />
          </div>
          <span>{uploadProgress}%</span>
        </div>}

        <div className="submit-row">
          <div>
            <span className="submit-kicker">READY WHEN YOU ARE</span>
            <p>Study作成後、ブラウザからストレージへ直接アップロードします。</p>
          </div>
          <Button className="primary-button submit-button" disabled={busy || billing?.usage.canCreate === false}>
            {busy ? "処理中…" : billing?.usage.canCreate === false ? "Cooldown / Limit" : "試合全体をStudyにする"}
          </Button>
        </div>
        {billing?.usage.canCreate === false && <p className="quota-warning">
          {billing.usage.nextAvailableAt
            ? `次のStudy作成: ${new Date(billing.usage.nextAvailableAt).toLocaleString("ja-JP")}`
            : "現在のプラン上限に達しています。"}
        </p>}
      </fieldset>
    </form>

    <p className="status-line" role="status">{message}</p>
    {studyUrl && <a className="study-link" href={studyUrl}>Studyを開く <span>→</span></a>}
  </>;
}
