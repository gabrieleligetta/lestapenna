# models

`silero_vad.onnx`: Silero VAD (github.com/snakers4/silero-vad), from the `silero-vad` 6.3 Python package,
MIT license (`SILERO_VAD_LICENSE`). Read by `probeVoiceNet` in `src/services/audioConvert.ts`.
After replacing it, run `src/scripts/voice-net-parity.ts` against a reference run: the thresholds of
`no_voice_heard` and of the second opinion were measured on its numbers (30-11-2026).
