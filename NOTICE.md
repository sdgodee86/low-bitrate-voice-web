# 授權與來源

## 模型（`models/`）

模型權重以 **CC BY-NC-SA 4.0**（<https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hant>）提供：要標示來源、只能非商業使用、修改後要用相同方式分享。

- **訓練資料：** AISHELL6-Whisper 的正常語音，CC BY-NC-SA 4.0，<https://zutm.github.io/AISHELL6-Whisper>。
  Cancan Li 等人，*AISHELL6-whisper: A Chinese Mandarin Audio-visual Whisper Speech Dataset with Speech Recognition Baselines*，arXiv:2509.23833。
- **老師模型：** Kanade 12.5 Hz（權重標示為 MIT），先用上述資料微調，再讓小模型學習它的碼與輸出。
- **聲碼器架構：** 依 [Vocos](https://github.com/gemelo-ai/vocos)（MIT）改為因果式，並加入音高輸入。

這個專案不包含資料集的錄音。

## 網頁程式（`*.js`、`*.html`、`*.css`）

MIT License，Copyright (c) 2026 sdgodee86。

## ONNX Runtime Web 1.20.1（`vendor/`）

MIT License，Copyright (c) Microsoft Corporation。

## MIT License 全文

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
