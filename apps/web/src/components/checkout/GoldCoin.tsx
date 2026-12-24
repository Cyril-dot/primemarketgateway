"use client";

import { useEffect, useRef, useState } from "react";
import type * as THREE from "three";

/**
 * GoldCoin — the one 3D accent on the payer pages. (The name is
 * legacy; the coin is PrimeMarket-branded: market-green enamel
 * face, PrimeMarket red rim, mint inner ring.)
 *
 * A procedurally built coin (three.js: cylinder + rim torus,
 * standard materials, two lights — no model files, no HDRI, no
 * textures), turning slowly beside the amount it belongs to. It is
 * dressing, never the meal: it loads lazily after the page is
 * interactive, never blocks the pay button, renders one static
 * frame when the visitor prefers reduced motion, pauses when the
 * tab is hidden or the coin scrolls off screen, and falls back to
 * a flat SVG coin when WebGL is unavailable. Everything is
 * disposed on unmount.
 */
export function GoldCoin({ className = "" }: { className?: string }) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const [webgl, setWebgl] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    let cleanup: (() => void) | undefined;
    const host = hostRef.current;
    if (!host) return;

    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    import("three")
      .then((T) => {
        if (cancelled || !hostRef.current) return;
        const el = hostRef.current;
        const size = Math.max(24, el.clientWidth || 64);

        const renderer = new T.WebGLRenderer({ antialias: true, alpha: true });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        renderer.setSize(size, size);
        renderer.domElement.style.display = "block";
        renderer.domElement.setAttribute("aria-hidden", "true");
        el.appendChild(renderer.domElement);

        const scene = new T.Scene();
        const camera = new T.PerspectiveCamera(34, 1, 0.1, 20);
        camera.position.set(0, 0.6, 4.4);
        camera.lookAt(0, 0, 0);

        const coin = new T.Group();
        // Low metalness on purpose: a standard material with high
        // metalness has nothing to reflect without an environment
        // map, so it renders near-black (notably under SwiftShader).
        // Mostly-diffuse enamel reads true PrimeMarket green/red
        // everywhere, including on the deep-green amount panel.
        const enamel = new T.MeshStandardMaterial({
          color: 0x0a7c42, metalness: 0.25, roughness: 0.28,
        });
        const primeRed = new T.MeshStandardMaterial({
          color: 0xd92d20, metalness: 0.2, roughness: 0.35,
        });
        const mint = new T.MeshStandardMaterial({
          color: 0xeaf6f0, metalness: 0.1, roughness: 0.4,
        });
        const face = new T.Mesh(new T.CylinderGeometry(1, 1, 0.14, 64), enamel);
        const rim = new T.Mesh(new T.TorusGeometry(0.97, 0.08, 12, 64), primeRed);
        rim.rotation.x = Math.PI / 2;
        const inner = new T.Mesh(new T.TorusGeometry(0.62, 0.035, 12, 64), mint);
        inner.rotation.x = Math.PI / 2;
        inner.position.y = 0.075;
        const innerBack = inner.clone();
        innerBack.position.y = -0.075;
        coin.add(face, rim, inner, innerBack);
        // Face-on to the camera, leaning back a touch — never
        // edge-on. A spinning coin is a dark sliver twice a turn;
        // this one sways instead, so the face is always visible.
        coin.rotation.x = Math.PI / 2 - 0.32;
        coin.rotation.y = 0;
        scene.add(coin);

        scene.add(new T.AmbientLight(0xffffff, 1.1));
        const key = new T.DirectionalLight(0xffffff, 2.2);
        key.position.set(2.5, 3, 4);
        scene.add(key);
        const fill = new T.DirectionalLight(0xffffff, 0.8);
        fill.position.set(-3, -1, 2);
        scene.add(fill);

        const render = () => renderer.render(scene, camera);
        render();
        setWebgl(true);

        let raf = 0;
        let visible = true;
        const tick = (now: number) => {
          if (cancelled) return;
          if (visible && !document.hidden) {
            // Sway, never spin: the face turns a little left and
            // right and catches the light, but never goes edge-on.
            coin.rotation.y = Math.sin(now / 1100) * 0.22;
            coin.rotation.x = Math.PI / 2 - 0.32 + Math.sin(now / 1400) * 0.06;
            coin.position.y = Math.sin(now / 900) * 0.04;
            render();
          }
          raf = requestAnimationFrame(tick);
        };
        if (!reduced) {
          raf = requestAnimationFrame(tick);
        }
        const onVis = () => {
          visible = !document.hidden;
          if (visible) render();
        };
        document.addEventListener("visibilitychange", onVis);
        const io = new IntersectionObserver(
          ([entry]) => {
            visible = entry.isIntersecting && !document.hidden;
            if (visible) render();
          },
          { threshold: 0.05 },
        );
        io.observe(el);
        const onResize = () => {
          const s = Math.max(24, el.clientWidth || 64);
          renderer.setSize(s, s);
          render();
        };
        const ro = new ResizeObserver(onResize);
        ro.observe(el);

        cleanup = () => {
          cancelAnimationFrame(raf);
          document.removeEventListener("visibilitychange", onVis);
          io.disconnect();
          ro.disconnect();
          scene.traverse((obj) => {
            const mesh = obj as THREE.Mesh;
            if (mesh.geometry) mesh.geometry.dispose();
            const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
            if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
            else if (mat) mat.dispose();
          });
          renderer.dispose();
          if (renderer.domElement.parentElement === el) el.removeChild(renderer.domElement);
        };
      })
      .catch(() => {
        if (!cancelled) setWebgl(false);
      });

    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, []);

  return (
    <span
      ref={hostRef}
      aria-hidden="true"
      className={`inline-block shrink-0 align-[-0.14em] ${className}`}
      style={{ width: "0.92em", height: "0.92em", fontSize: "inherit" }}
    >
      {webgl === false && (
        <svg viewBox="0 0 64 64" className="block h-full w-full" aria-hidden="true">
          <circle cx="32" cy="32" r="30" fill="#0A7C42" />
          <circle cx="32" cy="32" r="29" fill="none" stroke="#D92D20" strokeWidth="3" />
          <circle cx="32" cy="32" r="22" fill="none" stroke="#EAF6F0" strokeWidth="2.5" />
          <text x="32" y="41" textAnchor="middle" fontSize="26" fontWeight="800" fill="#FFFFFF" fontFamily="system-ui, sans-serif">₵</text>
        </svg>
      )}
    </span>
  );
}
