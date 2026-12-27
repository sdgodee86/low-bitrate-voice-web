// 送話端（encoder＋音色）與收話端（decoder＋聲碼器）各用一個 Worker 執行這個檔案。
// 兩端之間每 80 毫秒只傳一個 0 到 12799 的整數，就是每秒 171 位元。
importScripts("vendor/ort.wasm.min.js");
const UNIT = 1920, LA = 2, DLA = 1, OFF = 1232, VOICE = 120000;  // 80 ms；前瞻 2＋1 個碼；聲碼器落後的取樣數；5 秒
const LEVELS = [8, 8, 8, 5, 5];
const CACHE = "low-bitrate-voice-1";                             // 模型改版時要換號碼
const LOUD = 0.2;                                                 // 播放時說話段的目標音量（約 -14 dB）
const SILENT = 6516;                                              // 靜音碼：沒有人說話時送這個，收話端就不出聲
const CREST = 5.5;                                                // 語音的峰值約為均方根的幾倍
const FILES = { sender: ["spk", "enc"], receiver: ["dec", "voc"] };
const models = {};
let states, live = null;

const tensor = (data, dims) => new ort.Tensor("float32", data, dims);
const zeros = (dims) => tensor(new Float32Array(dims.reduce((a, b) => a * b, 1)), dims);
const fail = (error) => postMessage({ type: "error", message: String(error?.message ?? error) });

/** 下載一次就存在瀏覽器裡；不能存（例如無痕模式）就每次下載。 */
async function get(path) {
  const cache = await caches.open(CACHE).catch(() => null);
  const kept = await cache?.match(path);
  if (kept) { const data = await kept.arrayBuffer(); postMessage({ type: "bytes", n: data.byteLength }); return data; }
  const response = await fetch(path);
  if (!response.ok) throw Error(`下載失敗（${response.status}）`);
  const parts = [], reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    postMessage({ type: "bytes", n: value.length });
  }
  const blob = new Blob(parts);
  await cache?.put(path, new Response(blob)).catch(() => {});
  return blob.arrayBuffer();
}

async function init(role) {
  const home = new URL("vendor/", self.location.href).href;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = { mjs: home + "ort-wasm-simd-threaded.mjs" };
  if (role === "sender") ort.env.wasm.wasmBinary = await get("vendor/ort-wasm-simd-threaded.wasm");
  else {                                                         // 等送話端先下載，才不會抓兩次
    const cache = await caches.open(CACHE).catch(() => null);
    const kept = await cache?.match("vendor/ort-wasm-simd-threaded.wasm");
    ort.env.wasm.wasmBinary = await (kept ?? await fetch("vendor/ort-wasm-simd-threaded.wasm")).arrayBuffer();
  }
  states = await (await fetch("models/states.json")).json();
  for (const name of FILES[role]) models[name] = await ort.InferenceSession.create(new Uint8Array(await get(`models/${name}.onnx`)), { executionProviders: ["wasm"] });
  // 暖機，避免一開始就斷音
  if (role === "sender") { const e = new Encoder(); for (let i = 0; i < 6; i++) await e.push(new Float32Array(UNIT)); }
  else { const d = new Decoder(new Float32Array(128)); for (let i = 0; i < 6; i++) await d.push(6436); }
}

/** 帶狀態的模型：前一次輸出的狀態就是下一次的輸入。 */
class Step {
  constructor(name) {
    this.model = models[name];
    this.state = states[name].map(zeros);
    this.outputs = this.model.outputNames.length - this.state.length;
  }
  async run(...given) {
    const all = [...given, ...this.state], feeds = {};
    this.model.inputNames.forEach((name, i) => { feeds[name] = all[i]; });
    const result = await this.model.run(feeds), out = this.model.outputNames.map((name) => result[name]);
    this.state = out.slice(this.outputs);
    return out.slice(0, this.outputs);
  }
}

/** 有沒有人說話。模型沒學過環境聲，不擋掉的話會把底噪也變成怪聲音。用編碼器本來就有的前瞻，不增加延遲。 */
class Talk {
  constructor() { this.lows = []; this.recent = []; }
  push(block) {
    const all = [];
    for (let i = 0; i < UNIT; i += 240) all.push(power(block.subarray(i, i + 240)));
    const low = [...all].sort((a, b) => a - b)[1];
    if (low > 0) this.lows.push(low);                             // 全零是麥克風剛開啟或暫停收音，不是底噪
    if (this.lows.length > 25) this.lows.shift();                 // 底噪＝近 2 秒最安靜的時候
    const least = Math.max(0.01 / CREST ** 2, this.lows.length ? Math.min(...this.lows) * 5 : 0);     // 比平常說話小 20 dB，或接近底噪，就不算
    this.recent.push(all.filter((v) => v > least).length);
    if (this.recent.length > 5) this.recent.shift();
    return this.recent.reduce((a, b) => a + b, 0) >= 4;
  }
}

class Encoder {
  constructor() { this.step = new Step("enc"); this.talk = new Talk(); this.count = 0; }
  /** 80 ms 聲音（已調過音量）→ 一個整數；前兩次沒有輸出。 */
  async push(block) {
    const k = this.count++, talking = this.talk.push(block);
    const [code] = await this.step.run(tensor(block, [1, UNIT]), tensor(new Float32Array([k]), [1]));
    if (k < LA) return null;
    if (!talking) return SILENT;
    let token = 0;
    for (let i = 4; i >= 0; i--) { const half = LEVELS[i] >> 1; token = token * LEVELS[i] + Math.round(code.data[i] * half + half); }
    return token;
  }
}

class Decoder {
  constructor(voice) { this.voice = tensor(voice, [1, 128]); this.dec = new Step("dec"); this.voc = new Step("voc"); this.count = 0; this.quiet = false; this.gain = 1; }
  /** 一個整數 → 80 ms 聲音；第一次沒有輸出。start 是第一點對應的收音位置。 */
  async push(token) {
    const k = this.count++, code = new Float32Array(5), quiet = token === SILENT, from = this.gain;
    this.gain = quiet && this.quiet ? 0 : 1; this.quiet = quiet;  // 連續兩個靜音碼才淡出，字頭字尾不會被切掉
    for (let i = 0; i < 5; i++) { const half = LEVELS[i] >> 1; code[i] = (token % LEVELS[i] - half) / half; token = Math.floor(token / LEVELS[i]); }
    const [mel, pitch] = await this.dec.run(tensor(code, [1, 1, 5]), this.voice, tensor(new Float32Array([k]), [1]));
    if (k < DLA) return null;
    const [audio] = await this.voc.run(mel, pitch);
    return { start: (k - DLA) * UNIT - OFF, audio: audio.data.map((v, i) => v * (from + (this.gain - from) * i / UNIT)) };
  }
}

/** 說話的音量與範圍。只看說話的部分，所以碰到手機的一聲不會讓人聲變得太小。clear：說話比底噪大幾 dB。 */
function loudness(audio) {
  const all = [];
  for (let i = 0; i + 480 <= audio.length; i += 480) all.push(power(audio.subarray(i, i + 480)));
  const sorted = [...all].sort((a, b) => a - b), at = (q) => sorted[Math.floor(q * (sorted.length - 1))], floor = at(0.95) * 0.03;
  const loud = all.filter((v) => v > floor), mean = loud.reduce((a, b) => a + b, 0) / Math.max(1, loud.length);
  const first = all.findIndex((v) => v > floor), last = all.findLastIndex((v) => v > floor);
  return { peak: Math.max(1e-3, Math.sqrt(mean) * CREST), from: Math.max(0, first - 5) * 480, to: first < 0 ? audio.length : (last + 6) * 480, clear: 10 * Math.log10(mean / (at(0.05) + 1e-10)) };
}

async function voice(audio) {
  const { peak, from, to, clear } = loudness(audio), part = scale(audio.subarray(from, to), peak), w = new Float32Array(VOICE);
  for (let i = 0; i < VOICE; i++) w[i] = part[i % part.length];
  const { spk } = models, out = await spk.run({ [spk.inputNames[0]]: tensor(w, [1, VOICE]) });
  return { vector: out[spk.outputNames[0]].data.slice(), peak, clear };
}

/** 太大聲的地方平滑壓住，不會破音。 */
const soften = (v) => { const a = Math.abs(v); return a < 0.7 ? v : Math.sign(v) * (0.7 + 0.28 * Math.tanh((a - 0.7) / 0.28)); };
const power = (block) => { let sum = 0; for (const v of block) sum += v * v; return sum / block.length; };

/** 整段調到目標音量：只看有說話的部分。 */
function level(audio) {
  const all = [];
  for (let i = 0; i + 480 <= audio.length; i += 480) all.push(power(audio.subarray(i, i + 480)));
  const floor = Math.max(...all) * 0.01, loud = all.filter((v) => v > floor);
  const gain = loud.length ? Math.min(200, LOUD / Math.sqrt(loud.reduce((a, b) => a + b, 0) / loud.length)) : 1;
  return audio.map((v) => soften(v * gain));
}

/** 即時的音量調整：慢慢跟著說話的音量走，安靜時不動。 */
class Leveler {
  constructor() { this.gain = 1.3; this.mean = 0; }
  push(block) {
    const now = power(block), from = this.gain;
    if (now > 0.0009) {                                          // 模型輸出約 -30 dB 以上才算說話
      this.mean = this.mean ? this.mean + 0.08 * (now - this.mean) : 0.02;
      this.gain = Math.max(0.7, Math.min(4, LOUD / Math.sqrt(this.mean)));
    }
    return block.map((v, i) => soften(v * (from + (this.gain - from) * i / block.length)));
  }
}

const scale = (block, peak) => block.map((v) => Math.max(-1.5, Math.min(1.5, v / peak)));

// ---- 整段轉換：與即時完全相同的逐塊算法 ----
async function encodeAll(audio, peak) {
  const encoder = new Encoder(), tokens = [], begin = performance.now(), count = Math.ceil(audio.length / UNIT) + LA + DLA + 1;
  for (let k = 0; k < count; k++) {
    const block = new Float32Array(UNIT);
    block.set(audio.subarray(Math.min(k * UNIT, audio.length), Math.min((k + 1) * UNIT, audio.length)));
    const token = await encoder.push(scale(block, peak));
    if (token !== null) tokens.push(token);
    if (k % 5 === 0) postMessage({ type: "part", at: k / count });
  }
  return { tokens, ms: (performance.now() - begin) / count };
}

async function decodeAll(tokens, vector, length) {
  const decoder = new Decoder(vector), out = new Float32Array(length), begin = performance.now();
  for (let k = 0; k < tokens.length; k++) {
    const piece = await decoder.push(tokens[k]);
    piece?.audio.forEach((v, i) => { const at = piece.start + i; if (at >= 0 && at < length) out[at] = v; });
    if (k % 5 === 0) postMessage({ type: "part", at: k / tokens.length });
  }
  return { audio: level(out), ms: (performance.now() - begin) / tokens.length };
}

// ---- 即時 ----
function startSender({ input, output, peak }) {
  const me = live = { ports: [input, output] };
  let encoder = new Encoder(), queue = [], waiting = 0, taken = 0, base = 0, epoch = 0, busy = false;
  const pump = async () => {
    busy = true;
    try {
      while (live === me && waiting >= UNIT) {
        if (waiting > 24000) {                                   // 積壓超過 1 秒：丟掉，否則延遲會一直增加
          taken += waiting; queue = []; waiting = 0; base = taken; epoch++; encoder = new Encoder();
          postMessage({ type: "dropped" });
          break;
        }
        const block = new Float32Array(UNIT);
        let filled = 0;
        while (filled < UNIT) {
          const part = queue.shift(), use = part.subarray(0, UNIT - filled);
          block.set(use, filled); filled += use.length;
          if (use.length < part.length) queue.unshift(part.subarray(use.length));
        }
        waiting -= UNIT; taken += UNIT;
        const begin = performance.now(), token = await encoder.push(scale(block, peak));
        if (live !== me) return;
        if (token !== null) output.postMessage({ token, base, epoch });
        postMessage({ type: "step", ms: performance.now() - begin });
      }
    } catch (error) { fail(error); }
    busy = false;
  };
  input.onmessage = ({ data }) => { queue.push(data); waiting += data.length; if (!busy) pump(); };
}

function startReceiver({ input, output, vector }) {
  const me = live = { ports: [input, output] };
  const leveler = new Leveler();
  let decoder = null, epoch = -1, chain = Promise.resolve();
  input.onmessage = ({ data }) => {
    chain = chain.then(async () => {
      if (live !== me) return;
      if (data.epoch !== epoch) { epoch = data.epoch; decoder = new Decoder(vector); }
      const begin = performance.now(), piece = await decoder.push(data.token);
      if (live !== me) return;
      postMessage({ type: "step", ms: performance.now() - begin });
      if (piece) output.postMessage({ start: data.base + piece.start, audio: leveler.push(piece.audio), epoch });
    }).catch(fail);
  };
}

function stop() { live?.ports.forEach((port) => port.close()); live = null; }

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  try {
    let result;
    if (type === "init") await init(data.role);
    else if (type === "voice") result = await voice(data.audio);
    else if (type === "encode") result = await encodeAll(data.audio, data.peak);
    else if (type === "decode") result = await decodeAll(data.tokens, data.vector, data.length);
    else if (type === "loudness") result = loudness(data.audio);
    else if (type === "level") result = level(data.audio);
    else if (type === "send") startSender(data);
    else if (type === "receive") startReceiver(data);
    else if (type === "stop") stop();
    postMessage({ type: "reply", id, result });
  } catch (error) { postMessage({ type: "reply", id, error: String(error?.message ?? error) }); }
};
