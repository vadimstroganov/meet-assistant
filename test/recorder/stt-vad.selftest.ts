import { ChannelVad, PROFILES, SR } from "../../src/recorder/stt/vad";

let seed = 1;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
const amp = (db: number) => Math.pow(10, db / 20);

function build(noiseDb: number): Float32Array {
  const x = new Float32Array(20 * SR);
  for (let i = 0; i < x.length; i++) x[i] = rnd() * amp(noiseDb) * 1.7; // white noise, rms≈noiseDb
  const vowel = (t0: number, dur: number, f0: number, db: number) => {
    for (let i = Math.floor(t0 * SR); i < (t0 + dur) * SR; i++) {
      const t = i / SR;
      let v = 0;
      for (let h = 1; h <= 12; h++) v += Math.sin(2 * Math.PI * f0 * h * t) / h;
      const env = Math.min(1, (t - t0) / 0.02, (t0 + dur - t) / 0.02);
      x[i] += v * amp(db) * env;
    }
  };
  vowel(1.0, 0.2, 140, -22); // "Да"
  for (let t = 5; t < 8; t += 0.3) { // sentence: 150 ms voiced + 60 ms fricative + 90 ms gap
    vowel(t, 0.15, 120 + 30 * Math.sin(t), -22);
    for (let i = Math.floor((t + 0.15) * SR); i < (t + 0.21) * SR; i++) x[i] += rnd() * amp(-30);
  }
  for (let t = 10; t < 13; t += 0.15) for (let i = Math.floor(t * SR); i < (t + 0.005) * SR; i++) x[i] += rnd() * amp(-12); // typing
  let b = 0;
  for (let i = 15 * SR; i < 16 * SR; i++) { b = 0.995 * b + rnd() * 0.05; x[i] += b * amp(-18); } // rumble
  return x;
}

for (const [name, noise, prof] of [["self", -45, PROFILES.self], ["remote", -70, PROFILES.remote]] as const) {
  const f = build(noise);
  const pcm = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(f[i] * 32767)));
  const vad = new ChannelVad(prof);
  for (let o = 0; o < pcm.length; o += 16000 * 5 + 77) vad.push(pcm.subarray(o, Math.min(pcm.length, o + 16000 * 5 + 77)));
  const t0 = performance.now();
  const isl = vad.islands().map((r) => `${(r.start / SR).toFixed(2)}-${(r.end / SR).toFixed(2)}`);
  console.log(name, "islands", isl.join(", "), "stats", vad.stats(), `${(performance.now() - t0).toFixed(1)}ms`);
  console.log("  support Да", vad.support(0.9, 1.3), "typing", vad.support(10, 13), "rumble", vad.support(15, 16), "sentence", vad.support(5, 8));
}
