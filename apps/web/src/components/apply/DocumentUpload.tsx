"use client";

import { useState, useRef } from "react";
import { UploadSimple, CheckCircle, WarningCircle, FilePdf, ImageSquare } from "@phosphor-icons/react";

/**
 * Upload a document.
 *
 * Shows a preview, because someone photographing an ID card with a phone
 * gets a blurry or half-cropped shot often enough that discovering it a
 * week later in a rejection email is a bad outcome for everyone.
 *
 * The file is read in the browser and posted as a data URL. Encryption
 * happens on the server, so nothing here is a security boundary; the
 * checks below are there to catch honest mistakes early.
 */
const MAX_BYTES = 8 * 1024 * 1024;

export function DocumentUpload({
  docType,
  label,
  hint,
  existing,
  onUploaded,
}: {
  docType: string;
  label: string;
  hint?: string;
  existing?: boolean;
  onUploaded: () => void;
}) {
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(existing ?? false);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  async function handle(file: File) {
    setError(null);

    if (file.size > MAX_BYTES) {
      setError(`That file is ${(file.size / 1024 / 1024).toFixed(1)} MB. The limit is 8 MB.`);
      return;
    }
    if (!/^image\/(jpeg|png|webp)$|^application\/pdf$/.test(file.type)) {
      setError("Use a JPEG, PNG, WebP or PDF.");
      return;
    }

    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error("Could not read that file."));
      reader.readAsDataURL(file);
    });

    if (file.type.startsWith("image/")) setPreview(dataUrl);
    setBusy(true);

    try {
      const res = await fetch(`/api/v1/apply/documents`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ doc_type: docType, data: dataUrl, filename: file.name }),
      });
      const body = await res.json();
      if (!res.ok) {
        setError(body?.error?.message ?? "Upload failed.");
        setBusy(false);
        return;
      }
      setDone(true);
      onUploaded();
    } catch {
      setError("Could not reach the server. Check your connection.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className={`rounded-[24px] border border-dashed p-4 sm:p-5 transition-all ${
        dragging
          ? "border-[#0A7C42] bg-[#EAF6F0] ring-4 ring-[#0A7C42]/15"
          : done
            ? "border-[#0A7C42] bg-[#EAF6F0]"
            : error
              ? "border-[#D92D20] bg-[#FEF3F2]"
              : "border-[#B9CFC2] bg-white hover:border-[#0A7C42] hover:bg-[#F2F8F4]"
      }`}
      onDragOver={(e) => e.preventDefault()}
      onDragEnter={() => setDragging(true)}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const file = e.dataTransfer.files[0];
        if (file) handle(file);
      }}
    >
      <div className="flex gap-4 items-start">
        {preview ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={preview} alt="" className="h-20 w-20 sm:h-24 sm:w-24 shrink-0 object-cover rounded-2xl border border-[#BFE3D2] shadow-sm" />
        ) : (
          <div className={`grid h-20 w-20 sm:h-24 sm:w-24 shrink-0 place-items-center rounded-2xl border text-center ${done ? "border-[#BFE3D2] bg-white text-[#0A7C42]" : "border-[#DCE5DF] bg-[#F2F8F4] text-[#8A978F]"}`} aria-hidden="true">
            {done ? <CheckCircle size={30} weight="fill" /> : <ImageSquare size={30} weight="regular" />}
          </div>
        )}

        <div className="flex-1 min-w-0">
          <p className="type-label text-[0.96rem] text-[#0C1210] flex items-center gap-2.5 flex-wrap">
            {label}
            {done && (
              <span className="inline-flex items-center gap-1.5 text-[0.72rem] font-bold px-2.5 py-1 rounded-full bg-white border border-[#BFE3D2] text-[#0A7C42]">
                <CheckCircle size={13} weight="fill" aria-hidden="true" />
                On file
              </span>
            )}
          </p>
          {hint && <p className="text-[0.85rem] text-[#55645C] mt-0.5 leading-snug">{hint}</p>}
          <p className="flex items-center gap-1.5 text-[0.78rem] text-[#8A978F] mt-1.5"><FilePdf size={14} weight="regular" aria-hidden="true" /> JPEG, PNG, WebP or PDF · up to 8 MB</p>

          {error && (
            <p role="alert" className="flex items-start gap-1.5 text-[0.85rem] font-medium text-[#B42318] mt-2">
              <WarningCircle size={15} weight="fill" aria-hidden="true" className="mt-0.5 shrink-0" />{error}
            </p>
          )}

          <input
            ref={inputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp,application/pdf"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) handle(file);
            }}
          />
          <div className="flex items-center gap-3 flex-wrap mt-3">
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              disabled={busy}
              className="type-label inline-flex items-center gap-2 text-[0.88rem] min-h-[46px] px-5 py-2.5 rounded-[12px] bg-[#052E22] text-white hover:bg-[#0A7C42] cursor-pointer disabled:opacity-45 transition-colors"
            >
              {busy
                ? <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />
                : <UploadSimple size={16} weight="bold" aria-hidden="true" />}
              {busy ? "Uploading…" : done ? "Replace file" : "Choose file"}
            </button>
            <span className="text-[0.8rem] text-[#55645C] hidden sm:inline">or drag it here</span>
          </div>
          {busy && (
            <div className="mt-3 h-[3px] overflow-hidden rounded-full bg-[#DCE5DF]" role="status" aria-label="Uploading">
              <div className="h-full w-1/2 animate-pulse rounded-full bg-gradient-to-r from-[#D92D20] to-[#0A7C42]" />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
