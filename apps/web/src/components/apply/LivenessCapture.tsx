"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import { Button } from "@/components/ui/Button";
import { Camera, CheckCircle, ShieldCheck, WarningCircle } from "@phosphor-icons/react";

/**
 * Live face capture.
 *
 * WHAT THIS DOES NOT DO
 *
 * It does not decide anything. No face matching, no liveness
 * scoring, no ML in the browser. It captures a handful of frames
 * and hands them to the server, which forwards them to a
 * verification provider.
 *
 * That matters because a liveness check the client can evaluate
 * is a liveness check the client can lie about. Anything a
 * determined person controls, they control completely.
 *
 * WHAT HAPPENS TO THE IMAGES
 *
 * They live in this component's memory for a few seconds, go up
 * in one request, and are never written to disk on our side.
 * Biometric data is sensitive personal data under the Data
 * Protection Act, 2012, and the safest amount to store is none.
 *
 * The camera track is stopped explicitly on unmount, because a
 * camera light that stays on after a user has moved away is both
 * alarming and a fair complaint.
 */

type Phase = "idle" | "starting" | "ready" | "capturing" | "sending" | "done" | "error";

const PROMPTS = [
  { label: "Look straight at the camera", hold: 1200 },
  { label: "Turn your head slightly left", hold: 1400 },
  { label: "Turn your head slightly right", hold: 1400 },
  { label: "Look straight again and smile", hold: 1200 },
];

export function LivenessCapture({
  onComplete,
}: {
  onComplete: (result: { status: string; message: string }) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [prompt, setPrompt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [idNumber, setIdNumber] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");

  const stop = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  useEffect(() => stop, [stop]);

  async function start() {
    setError(null);
    setPhase("starting");

    /**
     * getUserMedia only exists in a SECURE CONTEXT.
     *
     * https:// and http://localhost count. http:// on a LAN address
     * does not, and in that case `navigator.mediaDevices` is simply
     * undefined, so the call throws a TypeError that looks nothing
     * like a permissions problem.
     *
     * That is almost always what has gone wrong when the camera
     * "does not work" in development: the page was opened on
     * http://192.168.x.x rather than http://localhost.
     */
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      const onLan = typeof window !== "undefined" && !["localhost", "127.0.0.1"].includes(window.location.hostname) && window.location.protocol !== "https:";
      setError(
        onLan
          ? `Your browser will not open a camera on ${window.location.origin}. Cameras need https, or plain http://localhost. Open this page at http://localhost:${window.location.port || "3002"} instead.`
          : "This browser does not support camera capture. Try Chrome, Edge or Safari.",
      );
      setPhase("error");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 720 }, height: { ideal: 720 } },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      setPhase("ready");
    } catch (err) {
      // Say which problem it is. "Camera error" leaves someone
      // toggling settings at random.
      // Each of these needs a different action from the user, so
      // they get different messages. "Camera error" leaves someone
      // toggling settings at random.
      const name = (err as Error).name;
      const messages: Record<string, string> = {
        NotAllowedError: "Camera access was refused. Click the camera icon in your address bar, allow access, then try again.",
        NotFoundError: "No camera found on this device. You can finish this step on a phone instead.",
        NotReadableError: "Another app is using the camera. Close Zoom, Teams or Meet and try again.",
        OverconstrainedError: "This camera does not support the required resolution. Try a different one.",
        SecurityError: "Your browser blocked the camera on this address. Cameras need https, or http://localhost.",
      };
      setError(messages[name] ?? `Could not open the camera (${name || "unknown error"}). Close any other app using it and try again.`);
      setPhase("error");
    }
  }

  function grabFrame(): string | null {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return null;

    const canvas = document.createElement("canvas");
    // Square, matching the guide ring the user was aiming at.
    const size = Math.min(video.videoWidth, video.videoHeight);
    canvas.width = size;
    canvas.height = size;

    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(
      video,
      (video.videoWidth - size) / 2,
      (video.videoHeight - size) / 2,
      size, size, 0, 0, size, size,
    );
    return canvas.toDataURL("image/jpeg", 0.85);
  }

  async function capture() {
    if (!idNumber.trim()) {
      setError("Enter the Ghana Card number first, exactly as printed.");
      return;
    }
    setError(null);
    setPhase("capturing");

    const frames: string[] = [];
    for (let i = 0; i < PROMPTS.length; i++) {
      setPrompt(i);
      await new Promise((r) => setTimeout(r, PROMPTS[i].hold));
      const frame = grabFrame();
      if (frame) frames.push(frame);
    }

    // Several frames across different head positions is what makes a
    // photo-of-a-photo detectable. One still would not.
    if (frames.length < 2) {
      setError("Capture did not complete. Check your lighting and try again.");
      setPhase("ready");
      return;
    }

    setPhase("sending");
    try {
      const res = await fetch(`/api/v1/apply/verify-identity`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          images: frames,
          id_type: "GHANA_CARD",
          id_number: idNumber.trim(),
          first_name: firstName.trim(),
          last_name: lastName.trim(),
        }),
      });
      const body = await res.json();

      // Camera off the moment the frames have gone. Nothing further
      // needs it, and leaving it running is a bad look.
      stop();

      if (!res.ok) {
        setError(body?.error?.message ?? "Verification failed.");
        setPhase("error");
        return;
      }
      setPhase("done");
      onComplete({ status: body.status, message: body.message });
    } catch {
      stop();
      setError("Could not reach the server. Check your connection and try again.");
      setPhase("error");
    }
  }

  return (
    <div className="grid gap-5">
      <div className="grid sm:grid-cols-3 gap-3">
        <label className="grid gap-1.5">
          <span className="type-label text-[0.82rem]">First name, as on the card</span>
          <input
            value={firstName}
            onChange={(e) => setFirstName(e.target.value)}
            className="px-3.5 py-3 min-h-[48px] rounded-xl bg-[#FBFDFC] focus:bg-white border border-[#D5E0D9] focus:border-[#0A7C42] focus:ring-4 focus:ring-[#0A7C42]/15 outline-none text-[0.95rem]"
          />
        </label>
        <label className="grid gap-1.5">
          <span className="type-label text-[0.82rem]">Surname</span>
          <input
            value={lastName}
            onChange={(e) => setLastName(e.target.value)}
            className="px-3.5 py-3 min-h-[48px] rounded-xl bg-[#FBFDFC] focus:bg-white border border-[#D5E0D9] focus:border-[#0A7C42] focus:ring-4 focus:ring-[#0A7C42]/15 outline-none text-[0.95rem]"
          />
        </label>
        <label className="grid gap-1.5">
          <span className="type-label text-[0.82rem]">Ghana Card number</span>
          <input
            value={idNumber}
            onChange={(e) => setIdNumber(e.target.value)}
            placeholder="GHA-000000000-0"
            className="type-mono px-3.5 py-3 min-h-[48px] rounded-xl bg-[#FBFDFC] focus:bg-white border border-[#D5E0D9] focus:border-[#0A7C42] focus:ring-4 focus:ring-[#0A7C42]/15 outline-none placeholder:text-[#6b7280]"
          />
        </label>
      </div>

      <div className="grid sm:grid-cols-[300px_1fr] gap-6 items-start">
        <div className="relative aspect-square rounded-[24px] overflow-hidden bg-[#052E22] border border-[#052E22] shadow-[0_24px_48px_-24px_rgba(5,46,34,0.65)] ring-1 ring-white/10 mx-auto w-full max-w-[340px] sm:max-w-none">
          <video
            ref={videoRef}
            playsInline
            muted
            // Mirrored, because an unmirrored view of yourself is
            // disorienting and people move the wrong way.
            className="w-full h-full object-cover scale-x-[-1]"
          />

          {/* Guide ring. Aiming at a shape is far easier than
              following an instruction to "centre your face". */}
          {(phase === "ready" || phase === "capturing") && (
            <div className="absolute inset-0 grid place-items-center pointer-events-none">
              <div
                className={`w-[62%] aspect-[3/4] rounded-[50%] border-4 transition-colors ${
                  phase === "capturing" ? "border-[#6CE9A6]" : "border-white/70"
                }`}
              />
            </div>
          )}

          {phase === "capturing" && (
            <div className="absolute inset-x-0 bottom-0 bg-[#052E22]/92 backdrop-blur px-4 py-3.5">
              <p className="type-label text-[0.92rem] text-white text-center">{PROMPTS[prompt].label}</p>
              <div className="flex gap-1.5 justify-center mt-2">
                {PROMPTS.map((_, i) => (
                  <span
                    key={i}
                    className={`h-1.5 w-9 rounded-full transition-colors ${i < prompt ? "bg-[#0A7C42]" : i === prompt ? "bg-[#D92D20]" : "bg-white/25"}`}
                  />
                ))}
              </div>
            </div>
          )}

          {(phase === "idle" || phase === "error") && (
            <div className="absolute inset-0 grid place-items-center text-center px-6">
              <div>
                <span className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-white/10 text-white ring-1 ring-white/20">
                  <Camera size={26} weight="regular" aria-hidden="true" />
                </span>
                <p className="text-[0.9rem] font-medium text-white/85 mt-3.5 leading-relaxed">
                  Your camera stays off until you start.
                </p>
                <p className="type-mono text-[0.68rem] uppercase tracking-[0.12em] text-[#9DB3A8] mt-2">Face scan · Ghana Card</p>
              </div>
            </div>
          )}

          {phase === "sending" && (
            <div className="absolute inset-0 grid place-items-center bg-[#052E22]/92 backdrop-blur" role="status">
              <div className="text-center">
                <span className="mx-auto block h-9 w-9 animate-spin rounded-full border-[3px] border-white/25 border-t-[#6CE9A6]" aria-hidden="true" />
                <p className="type-label text-[0.92rem] text-white mt-3.5">Checking your scan…</p>
              </div>
            </div>
          )}
        </div>

        <div className="grid gap-4">
          <div>
            <h3 className="type-heading text-[1.15rem] text-[#0C1210] mb-2.5">Before you start</h3>
            <ul className="grid gap-2 text-[0.89rem] text-[#3E4F45]">
              {[
                "Face a window or a lamp, not away from one",
                "Take off glasses, hats and anything covering your face",
                "Be alone in the frame",
                "Have the physical Ghana Card to hand",
              ].map((tip) => (
                <li key={tip} className="flex gap-2.5 items-baseline">
                  <CheckCircle size={15} weight="fill" className="text-[#0A7C42] shrink-0 translate-y-[2px]" aria-hidden="true" />
                  <span>{tip}</span>
                </li>
              ))}
            </ul>
          </div>

          {error && (
            <p role="alert" className="flex items-start gap-2 text-[0.88rem] font-medium bg-[#FEF3F2] border border-[#F5C6C2] text-[#B42318] rounded-xl px-4 py-3 leading-relaxed">
              <WarningCircle size={16} weight="fill" aria-hidden="true" className="mt-0.5 shrink-0" />
              {error}
            </p>
          )}

          <div className="flex gap-2 flex-wrap">
            {phase === "idle" && <Button onClick={start} variant="green"><Camera size={17} weight="regular" aria-hidden="true" /> Turn on camera</Button>}
            {phase === "starting" && <Button disabled><span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" /> Starting…</Button>}
            {phase === "ready" && (
              <>
                <Button onClick={capture} variant="green">Start face scan</Button>
                <Button onClick={() => { stop(); setPhase("idle"); }} variant="outline">Cancel</Button>
              </>
            )}
            {(phase === "capturing" || phase === "sending") && <Button disabled>Hold still</Button>}
            {phase === "error" && <Button onClick={start} variant="green">Try again</Button>}
            {phase === "done" && (
              <p className="inline-flex items-center gap-2 text-[0.9rem] font-semibold text-[#0A7C42] bg-[#EAF6F0] border border-[#BFE3D2] rounded-xl px-4 py-2.5">
                <CheckCircle size={16} weight="fill" aria-hidden="true" />
                Scan sent.
              </p>
            )}
          </div>

          <p className="flex items-start gap-2 text-[0.82rem] text-[#55645C] leading-relaxed max-w-[52ch] rounded-xl border border-[#DCE5DF] bg-[#F2F8F4] px-3.5 py-2.5">
            <ShieldCheck size={16} weight="bold" className="mt-0.5 shrink-0 text-[#0A7C42]" aria-hidden="true" />
            <span>One frame is kept, encrypted, so a reviewer can compare it with the photo on your Ghana
            Card. It is deleted after your application is decided.</span>
          </p>
        </div>
      </div>
    </div>
  );
}
