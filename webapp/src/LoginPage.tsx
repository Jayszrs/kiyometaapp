import { useState } from "react";
import { userError } from "./lib/resultCodes";
import { Icon, Btn, TextInput } from "./App";
import { signIn } from "./lib/auth";
import type { Lang } from "./App";

type LoginError = { key: "required" | "invalid_credentials" | "other"; err?: unknown };

function isInvalidCredentials(err: unknown): boolean {
  const value = err as { message?: string; code?: string; status?: number } | null;
  const message = String(value?.message ?? "").toLowerCase();
  return value?.code === "invalid_credentials" || value?.status === 400 && message.includes("invalid login credentials") || message.includes("invalid login credentials");
}

export default function LoginPage({ lang, setLang }: { lang: Lang; setLang: (lang: Lang) => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<LoginError | null>(null);
  const [busy, setBusy] = useState(false);

  const errorMessage = !error
    ? ""
    : error.key === "required"
      ? (lang === "ja" ? "ユーザー名とパスワードを入力してください。" : "Username and password are required.")
      : error.key === "invalid_credentials"
        ? (lang === "ja" ? "ユーザー名またはパスワードが正しくありません。" : "Incorrect username or password.")
        : userError(error.err, lang);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    // Read from the form DOM so OS autofill / WebView keyboards that skip
    // React onChange still work (button must not be gated on reactive state).
    const fd = new FormData(e.currentTarget);
    const submittedIdentity = String(fd.get("identity") ?? "").trim();
    const submittedPassword = String(fd.get("password") ?? "");
    if (!submittedIdentity || !submittedPassword) {
      setError({ key: "required" });
      return;
    }
    setBusy(true);
    try {
      await signIn(submittedIdentity, submittedPassword);
    } catch (err) {
      setError(isInvalidCredentials(err) ? { key: "invalid_credentials" } : { key: "other", err });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative flex min-h-full w-full max-w-full items-center justify-center overflow-x-clip bg-[#f5f6f8] p-3 sm:p-6" style={{ fontFamily: "'Work Sans', system-ui, sans-serif" }}>
      <form onSubmit={handleSubmit} className="box-border w-full max-w-sm rounded-lg border border-slate-200 bg-white p-5 shadow-sm sm:p-8">
        <div className="mb-6 flex items-center justify-between gap-2 sm:gap-3">
          <div className="flex min-w-0 items-center gap-2 sm:gap-2.5">
            <img src="/app-logo.png" alt="Kiyometa" className="h-9 w-9 shrink-0 rounded object-cover shadow-sm sm:h-10 sm:w-10" />
            <div className="min-w-0">
              <p className="text-base font-700 leading-tight text-[#1a3458] sm:text-lg">Kiyometa</p>
              <p className="truncate text-xs leading-tight text-slate-500 sm:text-sm">{lang === "ja" ? "受注管理" : "Order Management"}</p>
            </div>
          </div>
          <div className="inline-flex shrink-0 rounded border border-slate-200 p-0.5" role="group" aria-label={lang === "ja" ? "表示言語" : "Display language"}>
            <button type="button" aria-pressed={lang === "ja"} onClick={() => setLang("ja")} className={`rounded px-1.5 py-1 text-[11px] font-600 transition-colors duration-150 sm:px-2 sm:py-1.5 sm:text-xs ${lang === "ja" ? "bg-[#1a3458] text-white" : "text-slate-600 hover:bg-slate-100"}`}>{lang === "ja" ? "日本語" : "Japanese"}</button>
            <button type="button" aria-pressed={lang === "en"} onClick={() => setLang("en")} className={`rounded px-1.5 py-1 text-[11px] font-600 transition-colors duration-150 sm:px-2 sm:py-1.5 sm:text-xs ${lang === "en" ? "bg-[#1a3458] text-white" : "text-slate-600 hover:bg-slate-100"}`}>{lang === "ja" ? "英語" : "English"}</button>
          </div>
        </div>

        {errorMessage && (
          <div className="flex items-start gap-2 px-3 py-2.5 mb-4 bg-red-50 border border-red-200 rounded-sm">
            <Icon name="alert-triangle" size={15} className="text-red-600 mt-0.5 shrink-0" />
            <p className="text-sm text-red-700">{errorMessage}</p>
          </div>
        )}

        <label className="block mb-4">
          <span className="block text-sm font-600 text-slate-500 mb-1">{lang === "ja" ? "ユーザー名またはメールアドレス" : "Username or email"}</span>
          <TextInput name="identity" value={username} onChange={setUsername} placeholder={lang === "ja" ? "ユーザー名またはメールアドレス" : "Username or email"} />
        </label>
        <label className="block mb-6">
          <span className="block text-sm font-600 text-slate-500 mb-1">{lang === "ja" ? "パスワード" : "Password"}</span>
          <TextInput name="password" type="password" value={password} onChange={setPassword} />
        </label>

        <Btn variant="primary" size="lg" className="w-full justify-center" disabled={busy}>
          {busy ? (lang === "ja" ? "ログイン中…" : "Signing in…") : (lang === "ja" ? "ログイン" : "Sign in")}
        </Btn>
      </form>
    </div>
  );
}
