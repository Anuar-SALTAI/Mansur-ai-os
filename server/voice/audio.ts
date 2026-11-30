import { MAX_RECORD_BYTES, SAMPLE_RATE, WAV_HEADER_BYTES } from '../../shared/voice.ts'
import { CoreError } from '../errors.ts'

export function duration(wav: Buffer) {
  if (wav.length < WAV_HEADER_BYTES + 2 || wav.length > MAX_RECORD_BYTES || wav.length % 2 ||
      wav.toString('ascii', 0, 4) !== 'RIFF' || wav.readUInt32LE(4) !== wav.length - 8 ||
      wav.toString('ascii', 8, 16) !== 'WAVEfmt ' || wav.readUInt32LE(16) !== 16 ||
      wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 || wav.readUInt32LE(24) !== SAMPLE_RATE ||
      wav.readUInt32LE(28) !== SAMPLE_RATE * 2 || wav.readUInt16LE(32) !== 2 || wav.readUInt16LE(34) !== 16 ||
      wav.toString('ascii', 36, 40) !== 'data' || wav.readUInt32LE(40) !== wav.length - WAV_HEADER_BYTES) {
    throw new CoreError('voice_audio')
  }
  return (wav.length - WAV_HEADER_BYTES) / (SAMPLE_RATE * 2)
}
