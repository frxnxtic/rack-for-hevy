import { useEffect, useState } from "preact/hooks";
import { TickTrack } from "../ui/TickTrack";
import { Brand, Footer, Link } from "../ui/Shell";

/** 3 sets × 12 reps = 36 ticks. When all 36 are lit, the weight moves. */
function Demo() {
  const [reps, setReps] = useState(0);
  const reduce = typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  useEffect(() => {
    if (reduce) { setReps(36); return; }
    let n = 0;
    let t: number;
    const tick = () => {
      n += 1;
      setReps(n);
      if (n < 36) t = window.setTimeout(tick, n % 12 === 0 ? 420 : 55);
      else t = window.setTimeout(() => { n = 0; setReps(0); t = window.setTimeout(tick, 700); }, 3600);
    };
    t = window.setTimeout(tick, 500);
    return () => clearTimeout(t);
  }, []);
  const done = reps >= 36;
  const set = Math.min(3, Math.floor(reps / 12) + (reps % 12 ? 1 : 0)) || 1;
  return (
    <figure class="demo">
      <TickTrack progress={reps / 60} size={260} marker={done ? 36 : null} label="Three sets of twelve done, the lat pulldown moves from 52 to 59 kilograms">
        <div class={done ? "demo-weight is-up" : "demo-weight"}>
          <span class="wide num">{done ? "59" : "52"}</span>
          <span class="demo-unit">kg</span>
        </div>
        <div class="demo-sub small num">{done ? "next session" : `set ${set} · ${reps % 12 === 0 && reps > 0 ? 12 : reps % 12} reps`}</div>
      </TickTrack>
      <figcaption class="small muted">Lat Pulldown · 3×12 closed at 52 kg → <strong class="accent">59 kg</strong>, the next pin on that stack.</figcaption>
    </figure>
  );
}

export function Landing() {
  const q = new URLSearchParams(location.search);
  return (
    <div class="page landing">
      <header class="appbar"><Brand /><Link href="/privacy" class="tab">Privacy</Link></header>

      {q.has("denied") && <p class="notice" role="status">You declined access in Hevy, so nothing was read or saved.</p>}
      {q.has("signedOut") && <p class="notice" role="status">Your session ended. Connect again to pick up where you left off.</p>}
      {q.has("disconnected") && <p class="notice" role="status">Disconnected. Everything Rack stored about you is deleted.</p>}
      {q.has("error") && <p class="notice error" role="alert">Connecting to Hevy failed. Try again in a minute.</p>}

      <section class="hero">
        <div class="hero-copy stack" style={{ "--gap": "22px" }}>
          <h1>Your Hevy routines, progressed for the gym you actually train in.</h1>
          <p class="lede muted">
            Log a workout in Hevy as usual. Rack reads it, moves each exercise to the next weight your machines, dumbbells and plates can really make, and writes it back into the routine, with a note saying why.
          </p>
          <div class="hero-cta">
            <a class="btn" href="/oauth/start">Connect Hevy</a>
            <span class="small faint">Free. Undo any change. Disconnect deletes everything.</span>
          </div>
        </div>
        <Demo />
      </section>

      <section class="how" aria-labelledby="how-h">
        <h2 id="how-h">How it works</h2>
        <ol class="steps">
          <li><h3>Connect</h3><p class="muted">Rack reads your routines and recent workouts, and guesses your gym from the weights you've logged.</p></li>
          <li><h3>Check</h3><p class="muted">It shows what it would change right now. Fix a machine's weight stack, switch routines off, then turn it on.</p></li>
          <li><h3>Train</h3><p class="muted">Every saved workout updates its routine within seconds. Each change shows up in Rack with an Undo.</p></li>
        </ol>
      </section>

      <section class="honest" aria-labelledby="honest-h">
        <h2 id="honest-h">What Rack touches</h2>
        <dl class="facts">
          <div><dt>Reads</dt><dd class="muted">Your routines, workouts, exercise history and unit setting.</dd></div>
          <div><dt>Changes</dt><dd class="muted">Only the routines you turn on: set weights, rep ranges, and one pinned note per exercise starting with “Rack ·”. Your own notes stay.</dd></div>
          <div><dt>Never</dt><dd class="muted">Workouts, other people's data, or anything you didn't turn on. No ads, no selling, no AI training.</dd></div>
        </dl>
        <p class="small"><Link href="/privacy">Full data &amp; privacy details</Link></p>
      </section>

      <Footer />
    </div>
  );
}
