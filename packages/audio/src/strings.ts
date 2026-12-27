export type AudioLocale = 'en' | 'fr';

export interface AudioStrings {
  readonly locale: AudioLocale;
  readonly audioUnlockPrompt: string;
  readonly masterVolume: string;
  readonly mute: string;
  readonly unmute: string;
  readonly spatialProfileLabel: string;
  readonly profiles: {
    readonly auto: string;
    readonly full: string;
    readonly lite: string;
  };
  readonly acousticModels: {
    readonly engineV1: string;
    readonly engineV2Thickness: string;
  };
  readonly buses: {
    readonly dialogue: string;
    readonly critical: string;
    readonly combat: string;
    readonly music: string;
    readonly ambience: string;
    readonly master: string;
  };
  readonly controls: {
    readonly occlusion: string;
    readonly doppler: string;
    readonly reverb: string;
    readonly distanceModel: string;
  };
  readonly aria: {
    readonly volumeSlider: string;
    readonly muteToggle: string;
    readonly occlusionToggle: string;
  };
}

export const AUDIO_STRINGS_EN: AudioStrings = {
  locale: 'en',
  audioUnlockPrompt: 'Click or press any key to enable 3D spatial audio',
  masterVolume: 'Master Volume',
  mute: 'Mute Audio',
  unmute: 'Unmute Audio',
  spatialProfileLabel: 'DSP Memory Profile',
  profiles: {
    auto: 'Automatic',
    full: 'Full (56 MiB Slab)',
    lite: 'Lite (16 MiB Slab)',
  },
  acousticModels: {
    engineV1: 'Standard Material Occlusion',
    engineV2Thickness: 'Thickness-Aware Occlusion',
  },
  buses: {
    dialogue: 'Dialogue',
    critical: 'Critical Cues',
    combat: 'Combat & Effects',
    music: 'Music',
    ambience: 'Ambience',
    master: 'Master',
  },
  controls: {
    occlusion: 'Acoustic Occlusion',
    doppler: 'Doppler Shift',
    reverb: 'Room Reverb',
    distanceModel: 'Distance Attenuation',
  },
  aria: {
    volumeSlider: 'Adjust audio volume level',
    muteToggle: 'Toggle audio mute',
    occlusionToggle: 'Toggle 3D acoustic occlusion',
  },
};

export const AUDIO_STRINGS_FR: AudioStrings = {
  locale: 'fr',
  audioUnlockPrompt: 'Cliquez ou appuyez sur une touche pour activer l’audio spatial 3D',
  masterVolume: 'Volume principal',
  mute: 'Couper le son',
  unmute: 'Réactiver le son',
  spatialProfileLabel: 'Profil mémoire DSP',
  profiles: {
    auto: 'Automatique',
    full: 'Complet (banque 56 Mio)',
    lite: 'Léger (banque 16 Mio)',
  },
  acousticModels: {
    engineV1: 'Occlusion par matériau standard',
    engineV2Thickness: 'Occlusion sensible à l’épaisseur',
  },
  buses: {
    dialogue: 'Dialogues',
    critical: 'Alertes critiques',
    combat: 'Combat et effets',
    music: 'Musique',
    ambience: 'Ambiance',
    master: 'Principal',
  },
  controls: {
    occlusion: 'Occlusion acoustique',
    doppler: 'Effet Doppler',
    reverb: 'Réverbération',
    distanceModel: 'Atténuation de distance',
  },
  aria: {
    volumeSlider: 'Régler le niveau sonore',
    muteToggle: 'Activer ou désactiver le mode muet',
    occlusionToggle: 'Activer ou désactiver l’occlusion acoustique 3D',
  },
};

export function getAudioStrings(locale?: AudioLocale): AudioStrings {
  if (locale === 'fr') return AUDIO_STRINGS_FR;
  if (locale === 'en') return AUDIO_STRINGS_EN;
  const navLang =
    typeof navigator !== 'undefined' && typeof navigator.language === 'string'
      ? navigator.language.toLowerCase()
      : 'en';
  return navLang.startsWith('fr') ? AUDIO_STRINGS_FR : AUDIO_STRINGS_EN;
}
