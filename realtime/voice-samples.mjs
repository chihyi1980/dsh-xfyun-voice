/**
 * Render one fixed Chinese line in every OpenAI Realtime voice.
 *
 * The point is A/B listening, not a benchmark: the sentence is the sentence the
 * assistant actually has to say (a short result with a pointer to the screen),
 * so the comparison is about how a real answer sounds, not how a demo does.
 *
 * Each voice gets its own session. Switching voice inside one session is
 * refused by the API ("Cannot update a conversation's voice if assistant audio
 * is present"), which would silently render everything in the first voice.
 *
 * Run from the repository root: node voice-samples.mjs [voice ...]
 * Output: voice-samples/voice-<name>.wav
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { API_RATE, RealtimeBridge, openaiKey } from "./dsh-xfyun-voice/lib/realtime.js";

const LINE =
  "你這次收到的位置資訊只有「文心路三段」，沒有門牌號碼。要不要我直接撥電話給物流士，確認他能不能送上樓？";

/** The voice ids gpt-realtime-2.1 accepts; anything else is rejected outright. */
export const VOICES = ["marin", "cedar", "coral", "shimmer", "sage", "verse", "ballad", "alloy", "ash", "echo"];

const outIndex = process.argv.indexOf("--out");
const outDir = outIndex === -1 ? "voice-samples" : process.argv[outIndex + 1];
const voices =
  process.argv.slice(2).filter((arg, index, all) => !arg.startsWith("--") && all[index - 1] !== "--out").length > 0
    ? process.argv.slice(2).filter((arg, index, all) => !arg.startsWith("--") && all[index - 1] !== "--out")
    : VOICES;
mkdirSync(outDir, { recursive: true });

const key = openaiKey();
if (key === undefined) {
  console.error("FAIL: 找不到 OPENAI_API_KEY");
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

/** One voice, one session: connect, ask for the line, collect the audio. */
function render(voice) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const bridge = new RealtimeBridge({
      apiKey: key,
      voice,
      logger: { info: () => {}, warn: (text) => console.log(`  ! ${text}`), debug: () => {} },
      onAudio: (pcm) => chunks.push(pcm),
      onResponseDone: () => finish(),
      onError: (error) => {
        console.log(`  ! ${voice}: ${error.message}`);
        finish();
      },
    });
    function finish() {
      if (settled) return;
      settled = true;
      bridge.close();
      resolve(Buffer.concat(chunks));
    }
    const timer = setTimeout(finish, 45_000);
    timer.unref?.();
    bridge.connect();
    const waitOpen = setInterval(() => {
      if (!bridge.open) return;
      clearInterval(waitOpen);
      // session.update must land before the turn, or the reply keeps the default voice.
      setTimeout(() => bridge.sendUserText(`請把下面這句話原封不動地唸出來，只唸這句話，不要加任何其他內容：${LINE}`), 700);
    }, 100);
  });
}

async function main() {
  for (const voice of voices) {
    const pcm = await render(voice);
    if (pcm.length === 0) {
      console.log(`SKIP  ${voice} (no audio)`);
      continue;
    }
    const path = join(outDir, `voice-${voice}.wav`);
    writeFileSync(path, wav(pcm, API_RATE));
    console.log(`OK    ${voice}  ${(pcm.length / (API_RATE * 2)).toFixed(1)}s  ${path}`);
  }
  console.log(`\n${outDir}`);
}

main().catch((error) => {
  console.error(`FAIL: ${error?.message ?? error}`);
  process.exit(1);
});
