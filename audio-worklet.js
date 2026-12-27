// 音訊執行緒：收音、播放、延遲控制。收音與播放共用同一個時脈，所以延遲固定、不會漂移。
const SIZE = 1 << 20;               // 環形緩衝，約 43 秒
const BLOCK = 480;                  // 20 ms
const PAUSE = 0.8, SHORT = 0.6, LONG = 25, TAIL = 0.4;              // 說完再播（秒）：停多久算說完、太短不播、最長一段、播完後多久才收音
const SETTLE = 4;                   // 先觀察幾塊的到達時間，再決定播放延遲

class Duplex extends AudioWorkletProcessor {
  constructor() {
    super();
    this.original = new Float32Array(SIZE);
    this.decoded = new Float32Array(SIZE);
    this.now = this.end = 0;        // 已收音、已解碼到的取樣位置
    this.epoch = -1;
    this.block = new Float32Array(BLOCK);
    this.fill = 0;
    this.delay = this.worst = this.arrivals = this.underruns = 0;
    this.starving = this.playOriginal = false;
    this.turns = false;             // 說完再播：播放時不收音，喇叭聲才不會被收回去、讓模型一直自己說話
    this.state = "listen"; this.from = this.first = this.last = -1; this.at = this.rest = 0;
    this.gain = 1;                  // 聽原音時的放大倍數
    this.margin = Math.round(0.06 * sampleRate);
    this.port.onmessage = ({ data }) => {
      if (data.type === "ports") {
        this.capture = data.capture; this.turns = data.turns;
        data.playback.onmessage = (event) => this.receive(event.data);
      } else if (data.type === "listen") { this.playOriginal = data.original; this.gain = data.gain; }
    };
  }

  receive({ start, audio, epoch }) {
    if (epoch !== this.epoch) {     // 新的開始，或丟棄積壓之後重新開始
      this.epoch = epoch;
      this.arrivals = this.worst = this.delay = 0;
    }
    for (let i = 0; i < audio.length; i++) if (start + i >= 0) this.decoded[(start + i) % SIZE] = audio[i];
    this.end = start + audio.length;
    if (this.turns) this.listen(start, audio);
    this.arrivals++;
    this.worst = Math.max(this.worst, this.now - start);
    if (!this.delay && this.arrivals >= SETTLE) this.delay = Math.min(this.worst + this.margin, SIZE / 2);
    this.port.postMessage({ type: "stats", delay: this.delay, underruns: this.underruns, now: this.now, state: this.state, talking: this.first >= 0 });
  }

  /** 說完再播：沒人說話時解碼結果是全零，用它找出一段話的頭尾。 */
  listen(start, audio) {
    if (this.state !== "listen" || start < this.from) return;
    if (audio.some((v) => v !== 0)) { if (this.first < 0) this.first = Math.max(0, start); this.last = start + audio.length; }
    if (this.first < 0) return;
    const length = this.last - this.first;
    if (this.end - this.last < PAUSE * sampleRate && length < LONG * sampleRate) return;
    if (length >= SHORT * sampleRate) { this.state = "play"; this.at = this.first; this.rest = Math.round(TAIL * sampleRate); }
    this.first = -1;
  }

  /** 播放剛才那段話；播完再等一下才恢復收音。 */
  playTurn(output, count) {
    const source = this.playOriginal ? this.original : this.decoded;
    for (let i = 0; i < count; i++) {
      if (this.at < this.last) { const v = source[this.at++ % SIZE]; output[0][i] = this.playOriginal ? Math.tanh(v * this.gain) : v; }
      else if (--this.rest <= 0) { this.state = "listen"; this.from = this.now + count; break; }
    }
    for (let c = 1; c < output.length; c++) output[c].set(output[0]);
  }

  process(inputs, outputs) {
    const output = outputs[0], count = output[0].length, input = inputs[0]?.[0];
    for (let i = 0; i < count; i++) {
      const value = input && this.state === "listen" ? input[i] : 0;
      this.original[(this.now + i) % SIZE] = value;
      this.block[this.fill++] = value;
      if (this.fill === BLOCK) {
        const block = this.block.slice();
        if (this.capture) this.capture.postMessage(block);
        else this.port.postMessage({ type: "input", audio: block });
        this.fill = 0;
      }
    }
    if (this.turns) { if (this.state === "play") this.playTurn(output, count); }
    else if (this.delay) {
      const start = this.now - this.delay;
      if (start + count > this.end) {                             // 斷音：連續的只計一次，並把延遲拉長到足夠為止
        if (!this.starving) { this.starving = true; this.underruns++; }
        this.delay = Math.min(this.delay + count, SIZE / 2);
      } else if (start >= 0) {
        this.starving = false;
        const source = this.playOriginal ? this.original : this.decoded;
        for (let i = 0; i < count; i++) output[0][i] = source[(start + i) % SIZE];
        if (this.playOriginal) for (let i = 0; i < count; i++) output[0][i] = Math.tanh(output[0][i] * this.gain);
      }
      for (let c = 1; c < output.length; c++) output[c].set(output[0]);
    }
    this.now += count;
    return true;
  }
}
registerProcessor("duplex", Duplex);
