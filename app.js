const RATE = 24000, LONGEST = 30, ENROLL = 6;
const TOTAL = 74.3e6;                                             // 模型與執行元件的大小
const BITS = Math.log2(12800);                                    // 一個碼 13.64 位元
const $ = (id) => document.getElementById(id);
const say = (text) => { $("status").textContent = text; };
const meter = (value) => { $("progress").value = Math.max(0, Math.min(1, value)); };

let job = "loading";                                              // loading、need、idle、enroll、record、work、live、broken
let voice = null, original = null, model = null, session = null, player = null, hearOriginal = false;
const step = { sender: 0, receiver: 0 };

// ---- 背景運算 ----
let onPart = () => {}, got = 0;
class Peer {
  constructor(role) {
    this.role = role; this.waiting = new Map(); this.next = 0;
    this.worker = new Worker("worker.js?v=4");
    this.worker.onerror = (event) => broken(event.message || "無法啟動背景運算");
    this.worker.onmessage = ({ data }) => {
      if (data.type === "reply") {
        const { resolve, reject } = this.waiting.get(data.id);
        this.waiting.delete(data.id);
        data.error ? reject(Error(data.error)) : resolve(data.result);
      } else if (data.type === "bytes") { got += data.n; if (job === "loading") { meter(got / TOTAL); say(`載入模型 ${Math.min(74, Math.round(got / 1e6))} / 74 MB`); } }
      else if (data.type === "part") onPart(this.role, data.at);
      else if (data.type === "step") { const old = step[role]; step[role] = old ? old + 0.05 * (data.ms - old) : data.ms; }
      else if (data.type === "dropped") { if (session) session.dropped++; }
      else if (data.type === "error") stopLive(`中斷：${data.message}`);
    };
  }
  ask(type, data = {}, move = []) {
    return new Promise((resolve, reject) => { const id = this.next++; this.waiting.set(id, { resolve, reject }); this.worker.postMessage({ id, type, ...data }, move); });
  }
}
let sender, receiver;

function broken(text) { job = "broken"; say(`無法使用：${text}。請重新整理再試，或改用新版的 Chrome、Edge 或 Safari。`); update(); }

async function load() {
  job = "loading"; got = 0; say("載入模型…"); update();
  try {
    sender = new Peer("sender"); receiver = new Peer("receiver");
    await sender.ask("init", { role: "sender" });
    await receiver.ask("init", { role: "receiver" });
    localStorage.setItem("loaded", "1");
    navigator.storage?.persist?.().catch(() => {});
    job = "idle"; meter(0); say("準備好了。");
  } catch (error) { sender?.worker.terminate(); receiver?.worker.terminate(); broken(error.message); }
  update();
}

// ---- 麥克風 ----
function explain(error) {
  return {
    NotAllowedError: "沒有麥克風權限。請在瀏覽器的網站設定允許使用麥克風，再試一次。",
    NotFoundError: "找不到麥克風。", NotReadableError: "麥克風被其他程式占用。",
    NotSupportedError: "這個瀏覽器不支援 24 kHz 收音，請改用 Chrome、Edge 或 Safari。",
  }[error.name] ?? `發生錯誤：${error.message ?? error}`;
}

/** iPhone 收音後會停在通話模式，播放很小聲，所以要切換。其他瀏覽器沒有這個功能。 */
function audioMode(type) { try { if (navigator.audioSession) navigator.audioSession.type = type; } catch { /* 舊版沒有這個模式 */ } }

async function openMic() {
  if (!navigator.mediaDevices?.getUserMedia) throw Error("這個瀏覽器不能使用麥克風");
  audioMode("play-and-record");
  const context = new AudioContext({ sampleRate: RATE, latencyHint: "interactive" });   // 要在點擊當下建立
  let media;
  try {
    if (context.sampleRate !== RATE) throw new DOMException("", "NotSupportedError");
    media = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    await context.audioWorklet.addModule("audio-worklet.js?v=4");
    const node = new AudioWorkletNode(context, "duplex", { channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1] });
    context.createMediaStreamSource(media).connect(node);
    node.connect(context.destination);
    await context.resume();
    return { context, media, node };
  } catch (error) { media?.getTracks().forEach((t) => t.stop()); context.close(); throw error; }
}

function closeMic({ context, media, node }) { media.getTracks().forEach((t) => t.stop()); node.port.onmessage = null; context.close(); }

const peakOf = (audio) => audio.reduce((a, v) => Math.max(a, Math.abs(v)), 0);

/** 錄到時間到或 session.finish() 為止；取消時回傳 null。 */
async function capture(kind, seconds, hint) {
  stopPlayer(); job = "work"; say("開啟麥克風…"); meter(0); update();
  let mic;
  try { mic = await openMic(); } catch (error) { job = "idle"; say(explain(error)); update(); return null; }
  job = kind; say(hint); update();
  const audio = await new Promise((resolve) => {
    const all = new Float32Array(seconds * RATE);
    let size = 0, shown = -1;
    const finish = (keep) => resolve(keep ? all.slice(0, size) : null);
    session = { ...mic, finish };
    mic.media.getAudioTracks()[0].onended = () => finish(true);
    mic.node.port.onmessage = ({ data }) => {
      if (data.type !== "input") return;
      const part = data.audio.subarray(0, all.length - size);
      all.set(part, size); size += part.length;
      meter(size / all.length);
      const now = Math.floor(size / RATE);
      if (now !== shown) { shown = now; say(`${hint}　${now} 秒`); }
      if (size === all.length) finish(true);
    };
  });
  closeMic(mic); session = null; job = "idle"; meter(0);
  if (!audio) { say("離開畫面，錄音已取消。"); update(); return null; }
  const problem = audio.length < RATE ? "太短了，至少說 1 秒。" : peakOf(audio) < 0.01 ? "幾乎沒有收到聲音，請靠近一點再試。" : "";
  if (problem) { say(problem); update(); return null; }
  return audio;
}

// ---- 音色 ----
async function enroll() {
  if (job === "enroll") return session.finish(true);
  const audio = await capture("enroll", ENROLL, "請照平常音量說話");
  if (!audio) return;
  await work("計算音色中…", async () => {
    voice = await sender.ask("voice", { audio });
    localStorage.setItem("voice-3", JSON.stringify({ vector: [...voice.vector], peak: voice.peak }));
    say(voice.clear < 15 ? "音色登錄好了，但周圍有點吵，效果會比較差。建議換安靜的地方、靠近一點重新登錄。" : "音色登錄好了。");
  });
}

function savedVoice() {
  try { const v = JSON.parse(localStorage.getItem("voice-3")); return v?.vector?.length === 128 ? { vector: new Float32Array(v.vector), peak: v.peak } : null; } catch { return null; }
}

async function work(text, action) {
  job = "work"; say(text); update();
  try { await action(); } catch (error) { say(`處理失敗：${error.message}`); }
  job = "idle"; meter(0); update();
}

// ---- 錄音試聽 ----
async function record() {
  if (job === "record") return session.finish(true);
  const audio = await capture("record", LONGEST, "錄音中");
  if (!audio) return;
  await work("轉換中…", async () => {
    const own = voice ?? await sender.ask("voice", { audio }), { peak, clear } = await sender.ask("loudness", { audio });   // 音量依這段錄音
    onPart = (role, at) => meter((role === "sender" ? 0 : 0.5) + at / 2);
    const sent = await sender.ask("encode", { audio, peak });
    const back = await receiver.ask("decode", { tokens: sent.tokens, vector: own.vector, length: audio.length });
    original = await sender.ask("level", { audio }); model = back.audio;
    const count = Math.ceil(audio.length / 1920);
    $("result").textContent = `${(audio.length / RATE).toFixed(1)} 秒：原始 ${Math.round(audio.length * 2 / 1024)} KB → 傳送 ${Math.ceil(count * BITS / 8)} 位元組。\n每 80 毫秒運算 ${(sent.ms + back.ms).toFixed(0)} 毫秒。${voice ? "" : "\n還沒登錄音色，這次直接從這段錄音取音色。"}`;
    say(clear < 15 ? "轉換好了。這段錄音雜音偏大，字音容易跑掉，靠近一點說會比較好。" : "轉換好了，按播放比較。");
  });
}

function stopPlayer() { const old = player; player = null; if (old) { old.source.onended = null; old.context.close(); } }

function play(which) {
  const same = player?.which === which;
  stopPlayer();
  if (!same) {
    audioMode("playback");
    const audio = which === "original" ? original : model, context = new AudioContext();
    const buffer = context.createBuffer(1, audio.length, RATE), source = context.createBufferSource();
    buffer.copyToChannel(audio, 0); source.buffer = buffer; source.connect(context.destination);
    source.onended = () => { stopPlayer(); update(); };
    player = { which, context, source };
    context.resume(); source.start();
  }
  update();
}

// ---- 邊講邊聽 ----
let timer = 0, lock = null;
async function toggleLive() {
  if (job === "live") return stopLive("已停止。");
  stopPlayer(); job = "work"; hearOriginal = false; say("開啟麥克風…"); update();
  let mic;
  try {
    mic = await openMic();
    const mine = session = { ...mic, dropped: 0, stats: null, turns: !$("phones").checked, begin: performance.now() };
    const a = new MessageChannel(), b = new MessageChannel(), c = new MessageChannel();
    step.sender = step.receiver = 0;
    await receiver.ask("receive", { input: b.port2, output: c.port1, vector: voice.vector }, [b.port2, c.port1]);
    await sender.ask("send", { input: a.port2, output: b.port1, peak: voice.peak }, [a.port2, b.port1]);
    mic.node.port.onmessage = ({ data }) => { if (data.type === "stats") mine.stats = data; };
    mic.node.port.postMessage({ type: "ports", turns: mine.turns, capture: a.port1, playback: c.port2 }, [a.port1, c.port2]);
    mic.media.getAudioTracks()[0].onended = () => { if (session === mine) stopLive("麥克風已中斷。"); };
    job = "live"; say(mine.turns ? "說一句話，停一下就會播出來。" : "說話吧，會聽到模型的聲音。");
    timer = setInterval(refresh, 500);
    navigator.wakeLock?.request("screen").then((l) => { if (session === mine) lock = l; else l.release(); }).catch(() => {});
  } catch (error) {
    if (mic) closeMic(mic);
    sender.ask("stop"); receiver.ask("stop");
    session = null; job = "idle"; say(explain(error));
  }
  update();
}

function refresh() {
  const s = session?.stats;
  if (!s || job !== "live") return;
  const { context, dropped, turns } = session, device = Math.round(((context.baseLatency || 0) + (context.outputLatency || 0)) * 1000), cost = step.sender + step.receiver;
  meter(Math.max(step.sender, step.receiver) / 80);
  if (turns) say(s.state === "play" ? "播放中，這時不收音…" : s.talking ? "聽到你在說話…" : "說一句話，停一下就會播出來。");
  $("live-text").textContent = (turns ? "" : `延遲約 ${Math.round(s.delay / RATE * 1000) + device} 毫秒（模型 ${Math.round(s.delay / RATE * 1000)}＋播放 ${device}，不含麥克風）\n`) + `每 80 毫秒運算 ${cost.toFixed(0)} 毫秒\n${turns ? "" : `斷音 ${s.underruns} 次，`}已進行 ${Math.round(s.now / RATE)} 秒${dropped ? `\n運算跟不上，重來 ${dropped} 次` : ""}`;
}

function stopLive(text) {
  if (job !== "live") return;
  const last = $("live-text").textContent;
  clearInterval(timer); lock?.release().catch(() => {}); lock = null;
  closeMic(session); session = null; sender.ask("stop"); receiver.ask("stop");
  job = "idle"; meter(0); say(text); update();
  if (last) $("live-text").textContent = last;
}

// ---- 畫面 ----
function update() {
  const idle = job === "idle", on = (id, yes, text) => { $(id).disabled = !yes; if (text) $(id).textContent = text; };
  $("load").hidden = job !== "need";
  $("cards").classList.toggle("enrolled", Boolean(voice) && job !== "enroll");
  on("enroll", idle || job === "enroll", job === "enroll" ? "提早結束" : voice ? "重新登錄" : "登錄我的音色");
  on("record", idle || job === "record", job === "record" ? "停止錄音" : "開始錄音");
  on("play-original", idle && model, player?.which === "original" ? "停止" : "播放原音");
  on("play-model", idle && model, player?.which === "model" ? "停止" : "播放模型");
  on("live", (idle && voice) || job === "live", job === "live" ? "停止" : "開始");
  on("switch", job === "live", hearOriginal ? "改聽模型" : "改聽原音");
  $("phones").disabled = job === "live";
  $("voice-text").textContent = voice ? "已登錄。錄音試聽與邊講邊聽都會用這個音色。" : "還沒登錄。照平常音量說 6 秒話，模型才知道要用誰的聲音說。";
  if (job !== "live") $("live-text").textContent = voice ? "說一句話，停一下就會播出模型的聲音。戴耳機可以改成即時，約 0.5 秒後聽到自己。" : "請先登錄音色。";
}

$("load").onclick = load;
$("enroll").onclick = enroll;
$("record").onclick = record;
$("play-original").onclick = () => play("original");
$("play-model").onclick = () => play("model");
$("live").onclick = toggleLive;
$("switch").onclick = () => { hearOriginal = !hearOriginal; session?.node.port.postMessage({ type: "listen", original: hearOriginal, gain: Math.min(20, 1.6 / voice.peak) }); update(); };
document.addEventListener("visibilitychange", () => {             // 手機切到背景會停止收音，直接收乾淨
  if (!document.hidden || !matchMedia("(pointer: coarse)").matches) return;
  if (job === "live") stopLive("離開畫面，已停止。"); else if (job === "record" || job === "enroll") session?.finish(false);
});

voice = savedVoice();
if (localStorage.getItem("loaded")) load();
else { job = "need"; say("第一次使用要下載模型，之後會存在瀏覽器裡。"); update(); }
