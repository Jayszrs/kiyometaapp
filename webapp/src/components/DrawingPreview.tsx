import { useState } from "react";
import { Icon } from "./Icon";

export default function DrawingPreview({ src, path, signing, label, loadingLabel, errorLabel, removeLabel, onRemove }: {
  src: string;
  path: string;
  signing: boolean;
  label: string;
  loadingLabel: string;
  errorLabel: string;
  removeLabel: string;
  onRemove: () => void;
}) {
  const [loaded, setLoaded] = useState("");
  const [failedSrc, setFailedSrc] = useState("");
  const isPdf = src.startsWith("data:application/pdf;") || path.toLowerCase().endsWith(".pdf");
  const loading = src ? !isPdf && loaded !== src && failedSrc !== src : signing;
  const failed = src ? !isPdf && failedSrc === src : !signing;

  return (
    <div className="group relative aspect-video overflow-hidden rounded-sm border border-slate-200 bg-slate-50">
      {src && !isPdf && <img src={src} alt={label} onLoad={() => setLoaded(src)} onError={() => setFailedSrc(src)}
        className={`absolute inset-0 h-full w-full object-contain ${loaded === src ? "" : "opacity-0"}`} />}
      {src && isPdf && <div className="flex h-full flex-col items-center justify-center gap-1 text-xs text-slate-600">
        <Icon name="image" size={20} />{label} · PDF
      </div>}
      {loading && <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-2 text-center text-xs text-slate-600">
        <span aria-hidden="true" className="h-5 w-5 rounded-full border-2 border-slate-300 border-t-[#0d7377] motion-safe:animate-spin" />
        {loadingLabel}
      </div>}
      {failed && <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-amber-50 px-2 text-center text-xs text-amber-800">
        <Icon name="image" size={20} />{errorLabel}
      </div>}
      <button type="button" onClick={onRemove} title={removeLabel} aria-label={`${removeLabel} ${label}`}
        className="absolute right-0 top-0 flex h-11 w-11 cursor-pointer items-center justify-center text-red-600 transition-opacity [@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible:opacity-100">
        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-white/90 shadow-sm"><Icon name="close" size={14} /></span>
      </button>
    </div>
  );
}
