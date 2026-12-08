/**
 * Render one fixed Chinese line in each Gemini Live voice.
 *
 * Gemini does not reject an unknown `voiceName` at setup — it silently keeps
 * whatever default it likes — so there is no error to read the valid list from.
 * The only reliable test is empirical: render the same sentence with each
 * candidate and compare. Identical output means the name was ignored, so this
 * prints a hash per voice and refuses to call two of them distinct by name.
 *
 * Each voice gets its own session: Live does not change voice mid-conversation.
 *
 * Run from `realtime/`: node gemini-voices.mjs [voice ...] [--out DIR]
 * Output: gemini-voices/voice-<name>.wav
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GEMINI_MODEL, geminiKey } from "./dsh-xfyun-voice/lib/engines/gemini.js";
import { createEngine } from "./dsh-xfyun-voice/lib/engines/index.js";

/** The voice set Google documents for speech generation; Live accepts a subset. */
export const VOICES = [
  "Puck",
  "Charon",
  "Kore",
  "Fenrir",
  "Aoede",
  "Leda",
  "Orus",
  "Zephyr",
  "Callirrhoe",
  "Autonoe",
  "Enceladus",
  "Iapetus",
  "Umbriel",
  "Algieba",
  "Despina",
  "Erinome",
  "Algenib",
  "Rasalgethi",
  "Laomedeia",
  "Achernar",
  "Alnilam",
  "Schedar",
  "Gacrux",
  "Pulcherrima",
  "Achird",
  "Zubenelgenubi",
  "Vindemiatrix",
  "Sadachbia",
  "Sadaltager",
  "Sulafat",
];

const LINE =
  "你這次收到的位置資訊只有「文心路三段」，沒有門牌號碼。要不要我直接撥電話給物流士，確認他能不能送上樓？";

const outIndex = process.argv.indexOf("--out");
const outDir = outIndex === -1 ? "gemini-voices" : process.argv[outIndex + 1];
const voices =
  process.argv.slice(2).filter((arg, index, all) => !arg.startsWith("--") && all[index - 1] !== "--out").length > 0
    ? process.argv.slice(2).filter((arg, index, all) => !arg.startsWith("--") && all[index - 1] !== "--out")
    : VOICES;
mkdirSync(outDir, { recursive: true });

const key = geminiKey();
if (key === undefined) {
  console.error("FAIL: 找不到 GEMINI_API_KEY");
  process.exit(1);
}

/** Minimal WAV container so the clips play anywhere. */
function wav(pcm, rate) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

const OUTPUT_RATE = 24_000;

/** One voice, one session: connect, ask for the line, collect the audio. */
function render(voice) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const engine = createEngine("gemini", {
      apiKey: key,
      model: GEMINI_MODEL,
      voice,
      logger: { info: () => {}, warn: (text) => console.log(`  ! ${text}`), debug: () => {} },
      onAudio: (pcm) => chunks.push(pcm),
      onResponseDone: () => finish(),
      onError: (error) => {
        console.log(`  ! ${voice}: ${error.message.slice(0, 160)}`);
        finish();
      },
    });
    function finish() {
      if (settled) return;
      settled = true;
      engine.close();
      resolve(Buffer.concat(chunks));
    }
    const timer = setTimeout(finish, 45_000);
    timer.unref?.();
    engine.connect();
    const waitOpen = setInterval(() => {
      if (!engine.ready) return;
      clearInterval(waitOpen);
      setTimeout(() => engine.sendUserText(`請把下面這句話原封不動地唸出來，只唸這句話，不要加任何其他內容：${LINE}`), 600);
    }, 100);
  });
}

async function main() {
  const seen = new Map();
  for (const voice of voices) {
    const pcm = await render(voice);
    if (pcm.length === 0) {
      console.log(`SKIP  ${voice}  (no audio)`);
      continue;
    }
    const hash = createHash("sha256").update(pcm).digest("hex").slice(0, 12);
    const path = join(outDir, `voice-${voice}.wav`);
    writeFileSync(path, wav(pcm, OUTPUT_RATE));
    const same = seen.get(hash);
    if (same !== undefined) {
      console.log(`SAME  ${voice}  → identical audio to ${same} (name ignored)`);
      continue;
    }
    seen.set(hash, voice);
    console.log(`OK    ${voice}  ${(pcm.length / (OUTPUT_RATE * 2)).toFixed(1)}s  ${hash}  ${path}`);
  }
  console.log(`\n${seen.size} distinct voice(s), audio in ${outDir}`);
}

main().catch((error) => {
  console.error(`FAIL: ${error?.message ?? error}`);
  process.exit(1);
});
