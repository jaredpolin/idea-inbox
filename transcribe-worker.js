// Turns recorded speech into text, entirely on the phone (nothing is uploaded).
// The speech model (~75 MB) downloads once, then is kept on the device.
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

const MODEL = 'Xenova/whisper-base.en';
env.allowLocalModels = false;
env.backends.onnx.wasm.numThreads = 1;

let asr = null;
const files = new Map();

function load(id) {
  if (!asr) {
    asr = pipeline('automatic-speech-recognition', MODEL, {
      dtype: 'q8',
      device: 'wasm',
      progress_callback: p => {
        if (p.status === 'progress' && p.total) {
          files.set(p.file, { loaded: p.loaded, total: p.total });
          let loaded = 0, total = 0;
          for (const f of files.values()) { loaded += f.loaded; total += f.total; }
          postMessage({ id, type: 'loading', percent: Math.round((loaded / total) * 100) });
        }
      },
    });
    asr.catch(() => { asr = null; });
  }
  return asr;
}

self.onmessage = async ({ data }) => {
  const { id, audio } = data;
  try {
    const transcriber = await load(id);
    postMessage({ id, type: 'working' });
    const out = await transcriber(audio, { chunk_length_s: 30, stride_length_s: 5 });
    const text = (Array.isArray(out) ? out.map(o => o.text).join(' ') : out.text) || '';
    postMessage({ id, type: 'done', text: text.trim() });
  } catch (e) {
    postMessage({ id, type: 'error', message: String(e && e.message || e) });
  }
};
