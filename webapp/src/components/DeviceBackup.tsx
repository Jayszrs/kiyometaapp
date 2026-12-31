import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Lang } from "../App";
import { useAuth } from "../lib/auth";
import { DeviceBackupError, maxBackupBytes, parseDeviceBackup, restoreDeviceBackup, serializeDeviceBackup } from "../lib/deviceBackup";
import { saveFileNative } from "../lib/nativeBridge";
import { backupDeviceWork, type DeviceBackup } from "../lib/recoveryStorage";
import { useDialog } from "./AppDialog";

const BackupContext = createContext({ available: false, download: () => {}, open: () => {} });
export const useDeviceBackup = () => useContext(BackupContext);

export function DeviceBackupProvider({ lang, children }: { lang: Lang; children: ReactNode }) {
  const { profile } = useAuth();
  const dialog = useDialog();
  const input = useRef<HTMLInputElement>(null);
  const [backup, setBackup] = useState<DeviceBackup>();
  const text = (en: string, ja: string) => lang === "ja" ? ja : en;

  useEffect(() => {
    let active = true;
    const snapshot = () => {
      void backupDeviceWork(profile.id)
        .then(value => { if (active) setBackup(value); })
        .catch(() => { if (active) window.dispatchEvent(new Event("kiyometa-storage-error")); });
    };
    const timer = window.setInterval(snapshot, 60_000);
    window.addEventListener("kiyometa-resume", snapshot);
    snapshot();
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("kiyometa-resume", snapshot);
    };
  }, [profile.id]);

  const download = () => {
    if (!backup) return;
    const name = "kiyometa-device-backup-" + new Date(backup.createdAt).toISOString().slice(0, 10) + ".json";
    const json = serializeDeviceBackup(profile.id, backup);
    if (saveFileNative(name, "application/json", new TextEncoder().encode(json))) return;
    const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };

  const open = () => {
    void dialog.confirm(
      text("Choose a Kiyometa backup file from this account to restore saved drafts and pending work.", "同じアカウントのKiyometaバックアップファイルから下書きや保留中の作業を復元できます。"),
      {
        title: text("Device backup", "端末バックアップ"),
        confirmLabel: text("Restore from JSON", "JSONから復元"),
        cancelLabel: text("Close", "閉じる"),
        ...(backup && {
          secondaryActionLabel: text("Download device backup", "端末バックアップを保存"),
          secondaryActionPosition: "actions",
          onSecondaryAction: download,
        }),
      },
    ).then(confirmed => { if (confirmed) input.current?.click(); });
  };

  const restore = async (file: File) => {
    try {
      if (file.size > maxBackupBytes) throw new DeviceBackupError("invalid");
      const imported = parseDeviceBackup(await file.text(), profile.id);
      const date = new Date(imported.createdAt).toLocaleString(lang === "ja" ? "ja-JP" : "en");
      const confirmed = await dialog.confirm(
        text(
          `Restore the backup from ${date}? Matching drafts will be replaced. Existing pending work stays in the queue, and restored submissions can sync when connected. The app will reload.`,
          `${date} のバックアップを復元しますか？同じ下書きは上書きされます。現在の送信待ちは保持され、復元した送信は接続後に同期されます。アプリを再読み込みします。`,
        ),
        { title: text("Confirm backup restore", "バックアップの復元確認"), confirmLabel: text("Restore and reload", "復元して再読み込み") },
      );
      if (!confirmed) return;
      await backupDeviceWork(profile.id, Date.now(), true);
      restoreDeviceBackup(profile.id, imported);
      window.location.reload();
    } catch (error) {
      const reason = error instanceof DeviceBackupError ? error.reason : undefined;
      const message = reason === "account"
        ? text("This backup belongs to another account or has no account information. Sign in as the account that exported it.", "別のアカウントのバックアップ、またはアカウント情報がありません。保存時のアカウントでログインしてください。")
        : reason === "invalid" || reason === "empty"
          ? text("This file contains no valid Kiyometa backup to restore.", "このファイルには復元できるKiyometaバックアップがありません。")
          : text("The backup could not be restored. Check available storage and pending submissions, then try again.", "バックアップを復元できませんでした。空き容量と保留中の送信を確認して再試行してください。");
      void dialog.alert(message);
    }
  };

  return (
    <BackupContext.Provider value={{ available: Boolean(backup), download, open }}>
      {children}
      <input ref={input} type="file" hidden accept="application/json,.json" onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void restore(file);
      }} />
    </BackupContext.Provider>
  );
}
