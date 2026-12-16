import { useRef, useState, type PointerEvent } from "react";
import { CheckCircle2, Eraser } from "lucide-react";
import { supabase } from "../lib/supabase";

/** On a shared quotation: the customer types their name, draws a signature and accepts.
 *  accept_shared_quote() records it (supabase/2026-12-05-quote-e-signature.sql). */
export default function QuoteSignBox({ token, onSigned }: { token: string; onSigned: (name: string) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const [drawn, setDrawn] = useState(false);
  const [name, setName] = useState("");
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const point = (e: PointerEvent<HTMLCanvasElement>) => {
    const c = canvas.current!, r = c.getBoundingClientRect();
    return { x: ((e.clientX - r.left) * c.width) / r.width, y: ((e.clientY - r.top) * c.height) / r.height };
  };
  const down = (e: PointerEvent<HTMLCanvasElement>) => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    canvas.current!.setPointerCapture(e.pointerId);
    drawing.current = true;
    ctx.lineWidth = 2.5; ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.strokeStyle = "#111827";
    const p = point(e);
    ctx.beginPath(); ctx.moveTo(p.x, p.y);
  };
  const move = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return;
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    const p = point(e);
    ctx.lineTo(p.x, p.y); ctx.stroke();
    setDrawn(true);
  };
  const clear = () => {
    const c = canvas.current;
    c?.getContext("2d")?.clearRect(0, 0, c.width, c.height);
    setDrawn(false);
  };

  const sign = async () => {
    if (!supabase || busy) return;
    setBusy(true); setError("");
    try {
      const { error } = await supabase.rpc("accept_shared_quote", { p_token: token, p_name: name.trim(), p_signature: canvas.current!.toDataURL("image/png") });
      if (error) throw new Error(error.message);
      onSigned(name.trim());
    } catch (e) {
      setError(e instanceof Error ? e.message : "The signature could not be saved. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const ready = name.trim().length >= 2 && drawn && agree && !busy;
  return (
    <section aria-labelledby="sign-title" className="mt-6 rounded-xl border border-border bg-card p-5" data-no-i18n dir="ltr">
      <h2 id="sign-title" className="text-base font-semibold text-foreground">Accept and sign this quotation</h2>
      <p className="mt-1 text-sm text-muted-foreground">Type your name, sign in the box, and the seller is told right away.</p>
      <label className="mt-4 block text-sm font-medium text-foreground" htmlFor="signer-name">Full name</label>
      <input id="signer-name" className="input mt-1 w-full" maxLength={120} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
      <div className="mt-4 flex items-center justify-between">
        <span className="text-sm font-medium text-foreground">Signature</span>
        <button type="button" className="btn-ghost h-8 text-xs" onClick={clear} disabled={!drawn || busy}><Eraser size={14} /> Clear</button>
      </div>
      <canvas ref={canvas} width={600} height={180} aria-label="Draw your signature here"
        className="mt-1 h-[140px] w-full touch-none rounded-lg border border-dashed border-border bg-white"
        onPointerDown={down} onPointerMove={move} onPointerUp={() => { drawing.current = false; }} onPointerCancel={() => { drawing.current = false; }} />
      <label className="mt-4 flex items-start gap-2 text-sm text-foreground">
        <input type="checkbox" className="mt-0.5" checked={agree} onChange={(e) => setAgree(e.target.checked)} />
        <span>I accept this quotation, its prices and terms, and agree that this electronic signature is binding.</span>
      </label>
      {error && <p role="alert" className="mt-3 text-sm text-danger">{error}</p>}
      <button type="button" className="btn-primary mt-4 w-full sm:w-auto" disabled={!ready} onClick={() => void sign()}>
        <CheckCircle2 size={16} /> {busy ? "Signing…" : "Accept and sign"}
      </button>
    </section>
  );
}
