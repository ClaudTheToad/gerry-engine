export const AUDIO_QUANTUM_FRAMES_CONST = 128 as const;
export const ENGINE_AUDIO_WORKLET_PROCESSOR_NAME = 'gerry-audio-dsp-processor' as const;

export const PCM_CHUNK_TRANSFER_MAGIC = 0x5043_4d31 as const; // "PCM1"
export const PCM_CHUNK_HEADER_BYTES = 64 as const;
export const PCM_CHUNK_MAX_PAYLOAD_BYTES = 65_536 as const;
export const PCM_CHUNK_TOTAL_BYTES = 65_600 as const; // 64 + 65,536
export const PCM_CHUNK_ACK_OFFSET_WORDS = 4 as const;
export const PCM_CHUNK_TOKEN_OFFSET_WORDS = 5 as const;
export const PCM_CHUNK_ACK_OK = 1 as const;
export const PCM_CHUNK_ACK_REJECTED = 2 as const;
