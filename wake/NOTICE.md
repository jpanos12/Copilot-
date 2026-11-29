# Wake word files

This folder lets Copilot hear "Hey Jarvis" on the device, with no audio sent anywhere.

- `melspectrogram.onnx`, `embedding_model.onnx`, `hey_jarvis_v0.1.onnx`: pre-trained models from
  [openWakeWord](https://github.com/dscripka/openWakeWord) by David Scripka, unmodified, licensed
  [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). Personal, non-commercial use only.
  The embedding model is based on Google's speech_embedding model (Apache 2.0).
- `ort.wasm.min.js`, `ort-wasm-simd-threaded.mjs`, `ort-wasm-simd-threaded.wasm`:
  [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) 1.31.1 by Microsoft, MIT license.
- `wake.js`: part of Copilot.

Local change: the runtime's memory ceiling in ort-wasm-simd-threaded.mjs is lowered from 4 GB to 256 MB. iPadOS reserves the whole ceiling up front and refuses when it cannot, which stopped the wake word with "Out of memory".
