// 音訊執行緒：收音、播放、延遲控制。收音與播放共用同一個時脈，所以延遲固定、不會漂移。
const SIZE = 1 << 18;               // 環形緩衝，約 10.9 秒
const BLOCK = 480;                  // 20 ms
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
    this.gain = 1;                  // 聽原音時的放大倍數
    this.margin = Math.round(0.06 * sampleRate);
    this.port.onmessage = ({ data }) => {
      if (data.type === "ports") {
        this.capture = data.capture;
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
    this.arrivals++;
    this.worst = Math.max(this.worst, this.now - start);
    if (!this.delay && this.arrivals >= SETTLE) this.delay = Math.min(this.worst + this.margin, SIZE / 2);
    this.port.postMessage({ type: "stats", delay: this.delay, underruns: this.underruns, now: this.now });
  }

  process(inputs, outputs) {
    const output = outputs[0], count = output[0].length, input = inputs[0]?.[0];
    for (let i = 0; i < count; i++) {
      const value = input ? input[i] : 0;
      this.original[(this.now + i) % SIZE] = value;
      this.block[this.fill++] = value;
      if (this.fill === BLOCK) {
        const block = this.block.slice();
        if (this.capture) this.capture.postMessage(block);
        else this.port.postMessage({ type: "input", audio: block });
        this.fill = 0;
      }
    }
    if (this.delay) {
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
