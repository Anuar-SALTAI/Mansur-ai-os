# Telegram Ogg Opus test fixtures

All files contain a synthetic 420 Hz tone with no speech or account data. FFmpeg encoded the source as mono Opus at 48 kHz with libopus, 12 kbps, 20 ms frames and the VoIP application profile. The test assets are Base64 encoded to preserve the exact Ogg checksums.

| Fixture | Approximate duration | Container layout | SHA-256 of decoded fixture |
| --- | --- | --- | --- |
| android-eos | 4 seconds | 200 audio packets followed by one zero-byte EOS packet. Models the full-frame Android stop case. | `c709562e453d96b0f9dea6d4c5d9303945e5102b5a58040f3fab946227d599a1` |
| web-a | 3 seconds | 150 audio packets muxed by the Web A writer, then a zero-segment EOS page. | `9a6d0c3d04e806e429ca1b621636eadb1f0384863a128208b8783ad3134b34cd` |
| web-k | 5 seconds | 250 audio packets muxed by the Web K writer, then a zero-segment EOS page. | `22cf5925c396a51d68ff85a3abfb3c538b7a83a460859a0f2c649dba835a21e2` |

Recorder references [Telegram Android](https://github.com/DrKLO/Telegram/blob/master/TMessagesProj/jni/audio.c) · [Telegram Web A](https://github.com/Ajaxy/telegram-tt/blob/master/src/util/voiceRecording/oggOpusWriter.ts) · [Telegram Web K](https://github.com/morethanwords/tweb/blob/master/src/helpers/voiceRecorder/oggOpusWriter.ts)
